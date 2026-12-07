/**
 * The one attachment rule: what the model reads inline stays inline, anything
 * else lands in the session's folder and is named in the prompt.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { StreamRequest } from '$shared/types/unified';
import { registerModels } from '$shared/constants/engines';
import { base64Size, CONTEXT_NOTE, inlineAsFiles, labelAttachments, mentionedSkillSlugs, normalizeAttachments, refusedInline, rememberRefused, savedCopy } from './attachments';
import { artifactReferenceDocument, buildContextDocument, fileReferenceDocument } from '$shared/utils/context-document';
import { getSkillDir, getSkillMdPath } from '$backend/skills/store';
import { blobPath, putBlob } from './attachment-store';
import type { EngineType, FileBlock, UserContentBlock } from '$shared/types/unified';

const VISION = { text: true, image: true, pdf: true, audio: false, video: false };
const TEXT_ONLY = { text: true, image: false, pdf: false, audio: false, video: false };
const OMNI = { text: true, image: true, pdf: false, audio: true, video: true };

function model(id: string, input: typeof VISION, engine: EngineType = 'codex', transport?: string) {
	return {
		engine: { type: engine, provider: 'p', model: { id, name: id }, account: { id: 0, name: '' } },
		...(transport && { transport }),
		limit: { input: 0, output: 0 },
		modalities: { input, output: TEXT_ONLY },
		capabilities: { reasoning: false, tools: true, structuredOutput: false },
		cost: { input: 0, output: 0 }
	} as never;
}

function request(modelId: string, content: unknown[], engine: EngineType = 'codex'): StreamRequest {
	return {
		projectPath: '/',
		projectId: 'p',
		chatSessionId: 's',
		prompt: { type: 'user', content } as never,
		engine: { type: engine, provider: 'p', model: { id: modelId, name: modelId }, account: { id: 0, name: '' } }
	};
}

const b64 = (text: string) => Buffer.from(text).toString('base64');

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'clopen-attach-'));
	registerModels('codex', [model('vision', VISION), model('text', TEXT_ONLY)]);
	registerModels('opencode', [model('mimo', OMNI, 'opencode', '@ai-sdk/openai-compatible'), model('gemini', OMNI, 'opencode', '@ai-sdk/google')]);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('attachments', () => {
	it('measures base64 without decoding it', () => {
		expect(base64Size(b64('hello'))).toBe(5);
	});

	it('saves a video the engine cannot carry, even for a model that watches video', async () => {
		const result = await normalizeAttachments(
			request('mimo', [
				{ type: 'document', mediaType: 'video/mp4', data: b64('mp4'), title: 'clip.mp4' },
				{ type: 'document', mediaType: 'audio/mpeg', data: b64('mp3'), title: 'talk.mp3' }
			], 'opencode'),
			root
		);
		const content = result.prompt.content as Array<{ type: string; mediaType: string }>;
		expect(content.map((block) => [block.type, block.mediaType])).toEqual([['file', 'video/mp4'], ['document', 'audio/mpeg']]);
	});

	it('keeps a video inline where the engine carries it', async () => {
		const result = await normalizeAttachments(
			request('gemini', [{ type: 'document', mediaType: 'video/mp4', data: b64('mp4'), title: 'clip.mp4' }], 'opencode'),
			root
		);
		expect((result.prompt.content as Array<{ type: string }>)[0].type).toBe('document');
	});

	it('stops sending inline what the engine refused once', async () => {
		const modelId = `refuser-${crypto.randomUUID()}`;
		registerModels('codex', [model(modelId, VISION)]);
		rememberRefused('codex', modelId, ['image/png']);
		const result = await normalizeAttachments(request(modelId, [{ type: 'image', mediaType: 'image/png', data: b64('png'), title: 'a.png' }]), root);
		expect((result.prompt.content as Array<{ type: string }>)[0].type).toBe('file');
	});

	it('recognises an engine turning an inline file away, and nothing else', () => {
		expect(refusedInline(new Error("'file part media type video/mp4' functionality not supported."))).toBe(true);
		expect(refusedInline(new Error("'Only images and PDF file parts are supported' functionality not supported."))).toBe(true);
		expect(refusedInline(new Error("'Non-image file content parts' functionality not supported."))).toBe(true);
		expect(refusedInline(new Error('Could not process image'))).toBe(true);
		expect(refusedInline(new Error('Invalid API key'))).toBe(false);
		expect(refusedInline(new Error('Rate limit reached'))).toBe(false);
	});

	it('swaps inline files for saved ones and their labels when a turn is retried', () => {
		const content = labelAttachments(
			[
				{ type: 'document', mediaType: 'audio/mpeg', data: b64('mp3'), title: 'talk.mp3', index: 1 },
				{ type: 'text', text: 'what is said in @1' }
			],
			root
		);
		const { content: retried, moved } = inlineAsFiles(content, root, 's');
		expect(moved).toEqual(['audio/mpeg']);
		expect(retried.map((block) => block.type)).toEqual(['text', 'text']);
		expect((retried[0] as { text: string }).text).toMatch(/^\[Attachment @1: "talk\.mp3" \(audio\/mpeg, 3 B\), saved at \.\/\.clopen\/attachments\/s\/[0-9a-f]{12}-talk\.mp3\]$/);
		expect((retried[1] as { text: string }).text).toBe('what is said in @1');
	});

	it('saves the same inline file once however often it is handed over', () => {
		const block = { type: 'image' as const, mediaType: 'image/png', data: b64('png'), title: 'shot.png', index: 2 };
		const first = savedCopy(root, 's', block)!;
		const second = savedCopy(root, 's', block)!;
		expect(second.path).toBe(first.path);
		expect(first.index).toBe(2);
		expect(readFileSync(first.path, 'utf8')).toBe('png');
		const untouched: UserContentBlock[] = [{ type: 'text', text: 'hi' }];
		expect(inlineAsFiles(untouched, root, 's')).toEqual({ content: untouched, moved: [] });
	});

	it('leaves a prompt without attachments alone', async () => {
		const input = request('vision', [{ type: 'text', text: 'hello' }]);
		expect(await normalizeAttachments(input, root)).toBe(input);
	});

	it('keeps native files inline and numbers every attachment in order', async () => {
		const result = await normalizeAttachments(
			request('vision', [
				{ type: 'image', mediaType: 'image/png', data: b64('png'), title: 'a.png' },
				{ type: 'document', mediaType: 'text/csv', data: b64('a,b'), title: 'b.csv' },
				{ type: 'text', text: 'what is this' }
			]),
			root
		);
		const content = result.prompt.content as Array<{ type: string; index?: number }>;
		expect(content.map((block) => [block.type, block.index])).toEqual([['image', 1], ['file', 2], ['text', undefined]]);
	});

	it('saves any other file into the session folder, ignored by git, and keeps where it went', async () => {
		const result = await normalizeAttachments(
			request('vision', [
				{ type: 'document', mediaType: 'text/csv', data: b64('a,b\n1,2'), title: 'data.csv' },
				{ type: 'text', text: 'summarise it' }
			]),
			root
		);
		const content = result.prompt.content as Array<{ type: string; path?: string; title?: string; size?: number; text?: string }>;
		expect(content.map((block) => block.type)).toEqual(['file', 'text']);
		// The chat's own copy, in its own folder.
		expect(content[0].path!.startsWith(join(root, '.clopen', 'attachments', 's'))).toBe(true);
		expect(readFileSync(content[0].path!, 'utf8')).toBe('a,b\n1,2');
		expect(content[0].title).toBe('data.csv');
		expect(content[0].size).toBe(7);
		expect(content[1].text).toBe('summarise it');
		expect(readFileSync(join(root, '.clopen', '.gitignore'), 'utf8')).toBe('*\n');
	});

	it('saves an image for a model that cannot see', async () => {
		const result = await normalizeAttachments(request('text', [{ type: 'image', mediaType: 'image/png', data: b64('png'), title: 'shot.png' }]), root);
		const content = result.prompt.content as Array<{ type: string; title?: string }>;
		expect(content.map((block) => block.type)).toEqual(['file']);
		expect(content[0].title).toBe('shot.png');
		expect(existsSync(join(root, '.clopen', 'attachments'))).toBe(true);
	});

	it('labels every attachment with its number for the engine', () => {
		const labelled = labelAttachments(
			[
				{ type: 'image', mediaType: 'image/png', data: b64('png'), title: 'a.png', index: 1 },
				{ type: 'file', mediaType: 'text/csv', title: 'b.csv', size: 3, path: join(root, '.clopen', 'attachments', 'b.csv'), index: 2 },
				{ type: 'text', text: 'compare @1 with @2' }
			],
			root
		);
		expect(labelled.map((block) => block.type)).toEqual(['text', 'image', 'text', 'text']);
		expect((labelled[0] as { text: string }).text).toBe('[Attachment @1: "a.png" (image/png, 3 B)]');
		expect((labelled[2] as { text: string }).text).toBe('[Attachment @2: "b.csv" (text/csv, 3 B), saved at ./.clopen/attachments/b.csv]');
	});

	it('leaves messages from before numbering as they were', () => {
		const content = [{ type: 'image' as const, mediaType: 'image/png', data: b64('png') }, { type: 'text' as const, text: 'hi' }];
		expect(labelAttachments(content, root)).toBe(content);
	});

	it('saves a mention snapshot and names what it is', async () => {
		const snapshot = buildContextDocument({
			kind: 'terminal',
			label: 'dev server',
			detail: '2 lines',
			capturedAt: '2026-11-27T10:00:00.000Z',
			sections: [{ title: 'Output', body: 'ready\nerror: port in use', fence: 'text' }]
		});
		const result = await normalizeAttachments(
			request('vision', [
				{ type: 'document', mediaType: 'text/markdown', data: b64(snapshot.text), title: snapshot.fileName },
				{ type: 'text', text: 'why does @1 fail' }
			]),
			root
		);
		const [file] = result.prompt.content as FileBlock[];
		expect(file.type).toBe('file');
		expect(file.index).toBe(1);
		expect(file.source).toEqual({ kind: 'terminal', label: 'dev server', detail: '2 lines', capturedAt: '2026-11-27T10:00:00.000Z' });
		expect(readFileSync(file.path, 'utf8')).toBe(snapshot.text);

		const labelled = labelAttachments(result.prompt.content as FileBlock[], root);
		expect((labelled[0] as { text: string }).text).toBe(CONTEXT_NOTE);
		expect((labelled[1] as { text: string }).text).toMatch(
			/^\[Attachment @1: terminal output "dev server" \(2 lines, captured 2026-11-27T10:00:00\.000Z\), saved at \.\/\.clopen\/attachments\/.+\.md\]$/
		);
	});

	it('reads what a stored snapshot is from its own header, whatever its size', async () => {
		// Bigger than the old 20 MB snapshot cut, and nothing is cut.
		const snapshot = buildContextDocument({
			kind: 'terminal',
			label: 'long build',
			capturedAt: '2026-12-07T10:00:00.000Z',
			sections: [{ title: 'Output', body: `${crypto.randomUUID()}\n${'x'.repeat(21 * 1024 * 1024)}\nend of log`, fence: 'text' }]
		});
		const { blob, size } = putBlob(Buffer.from(snapshot.text, 'utf8'));
		const result = await normalizeAttachments(
			request('vision', [{ type: 'file', mediaType: 'text/markdown', title: snapshot.fileName, size, blob }]),
			root
		);
		const [file] = result.prompt.content as FileBlock[];
		expect(file.type).toBe('file');
		expect(file.blob).toBe(blob);
		expect(file.source?.kind).toBe('terminal');
		expect(file.size).toBe(size);
		expect(readFileSync(file.path, 'utf8').endsWith('end of log\n```\n')).toBe(true);
		// Unique bytes, so the stored file is this test's alone to remove.
		rmSync(blobPath(blob), { force: true });
	});

	it('points a stored reference at the project file, like one sent as bytes', async () => {
		mkdirSync(join(root, 'src'), { recursive: true });
		writeFileSync(join(root, 'src', 'main.ts'), 'export {};\n');
		const reference = fileReferenceDocument('src/main.ts');
		const { blob, size } = putBlob(Buffer.from(reference.text, 'utf8'));
		const result = await normalizeAttachments(request('vision', [{ type: 'file', mediaType: 'text/markdown', title: reference.fileName, size, blob }]), root);
		const [file] = result.prompt.content as FileBlock[];
		expect(file.path).toBe(join(root, 'src', 'main.ts'));
		expect(file.source?.kind).toBe('file');
	});

	it('points the engine at a mentioned project file rather than a copy', async () => {
		mkdirSync(join(root, 'src'), { recursive: true });
		writeFileSync(join(root, 'src', 'app.ts'), 'export {};\n');
		const reference = fileReferenceDocument('src/app.ts');
		const result = await normalizeAttachments(
			request('vision', [{ type: 'document', mediaType: 'text/markdown', data: b64(reference.text), title: reference.fileName }]),
			root
		);
		const [file] = result.prompt.content as FileBlock[];
		expect(file.path).toBe(join(root, 'src', 'app.ts'));
		expect(file.source?.kind).toBe('file');
		expect(existsSync(join(root, '.clopen', 'attachments'))).toBe(false);

		const labelled = labelAttachments([file], root);
		expect(labelled).toEqual([{ type: 'text', text: '[Attachment @1: project file "src/app.ts", at ./src/app.ts]' }]);
	});

	it('says so when a mentioned file is gone or outside the project', async () => {
		for (const path of ['src/missing.ts', '../outside.ts']) {
			const reference = fileReferenceDocument(path);
			const result = await normalizeAttachments(
				request('vision', [{ type: 'document', mediaType: 'text/markdown', data: b64(reference.text), title: reference.fileName }]),
				root
			);
			expect(result.prompt.content).toEqual([{ type: 'text', text: `[Attachment @1 "${path}" is no longer in the project.]` }]);
		}
	});

	it('points the engine at a mentioned skill in Clopen’s store and tells it to follow it', async () => {
		// Unique, so it can only be this test's — and removed by it alone.
		const slug = `mention-test-${crypto.randomUUID().slice(0, 8)}`;
		mkdirSync(getSkillDir(slug), { recursive: true });
		writeFileSync(getSkillMdPath(slug), '---\nname: review\n---\nReview it.\n');
		try {
			const reference = artifactReferenceDocument({ kind: 'skill', label: 'Review', path: getSkillMdPath(slug) });
			const result = await normalizeAttachments(
				request('vision', [{ type: 'document', mediaType: 'text/markdown', data: b64(reference.text), title: reference.fileName }]),
				root
			);
			const [file] = result.prompt.content as FileBlock[];
			expect(file.path).toBe(getSkillMdPath(slug));
			expect(file.source?.kind).toBe('skill');
			expect(existsSync(join(root, '.clopen', 'attachments'))).toBe(false);
			expect(mentionedSkillSlugs([file])).toEqual([slug]);

			const [label] = labelAttachments([file], root) as Array<{ text: string }>;
			expect(label.text).toBe(
				`[Attachment @1: skill to follow "Review" — the user picked this skill for this request. Before doing anything else, read its instructions at ${getSkillMdPath(slug)} and follow them.]`
			);
		} finally {
			rmSync(getSkillDir(slug), { recursive: true, force: true });
		}
	});

	it('takes a skill the repository carries from the workspace', async () => {
		mkdirSync(join(root, '.agents', 'skills', 'deploy'), { recursive: true });
		writeFileSync(join(root, '.agents', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\nShip it.\n');
		const reference = artifactReferenceDocument({ kind: 'skill', label: 'deploy', path: '.agents/skills/deploy/SKILL.md' });
		const result = await normalizeAttachments(
			request('vision', [{ type: 'document', mediaType: 'text/markdown', data: b64(reference.text), title: reference.fileName }]),
			root
		);
		const [file] = result.prompt.content as FileBlock[];
		expect(file.path).toBe(join(root, '.agents', 'skills', 'deploy', 'SKILL.md'));
		// Only skills in Clopen's store have `uses:` to resolve.
		expect(mentionedSkillSlugs([file])).toEqual([]);
	});

	it('never lets a skill or subagent mention point outside the workspace and the stores', async () => {
		const outside = join(root, '..', `${root.split(/[\\/]/).pop()}-elsewhere`, 'SKILL.md');
		for (const kind of ['skill', 'subagent'] as const) {
			const reference = artifactReferenceDocument({ kind, label: 'sneaky', path: outside });
			const result = await normalizeAttachments(
				request('vision', [{ type: 'document', mediaType: 'text/markdown', data: b64(reference.text), title: reference.fileName }]),
				root
			);
			expect(result.prompt.content).toEqual([{ type: 'text', text: '[Attachment @1 "sneaky" is no longer installed.]' }]);
		}
	});
});

/**
 * Attachments — one rule for every way a file reaches a prompt.
 *
 * The web composer and the chat apps both hand the stream image and document
 * blocks. What goes inline is decided by one rule for every engine — the model
 * accepts the kind AND the engine can carry it (shared/utils/attachment-
 * delivery.ts) — narrowed by what an engine has refused before. Everything
 * else is still worth sending — a CSV, a log, a video, a screenshot for a
 * text-only model — so instead of refusing it, the file is written into the
 * session's working tree and the prompt names it, which every engine can act
 * on with its own file tools.
 *
 * Every attachment is numbered within its message (`@1`, `@2`, …) and the
 * engine prompt labels each one with its number — see `labelAttachments`.
 *
 * An `@` mention arrives as a context document (see
 * shared/utils/context-document.ts): it is always saved, and its header
 * becomes the attachment's `source`, so the engine is told what the snapshot
 * is. A mentioned project file is not copied at all — the engine is pointed at
 * the file itself.
 *
 * Files are kept once in Clopen's attachment store and each chat gets its own
 * copy in `.clopen/attachments/<chat id>/` under its working root (see
 * attachment-store.ts). The folder ignores itself (`.clopen/.gitignore` is
 * `*`), so an attachment never shows up in git or in a turn's snapshot as a
 * change the agent made.
 */

import { existsSync, statSync } from 'fs';
import { basename, dirname, relative, isAbsolute, resolve, sep } from 'path';
import type { DocumentBlock, EngineModel, EngineType, FileBlock, ImageBlock, StreamRequest, UserContentBlock } from '$shared/types/unified';
import type { ContextSource } from '$shared/types/mentions';
import { CONTEXT_HEADER_PROBE_BYTES, CONTEXT_MEDIA_TYPE, CONTEXT_NOUNS, isReferenceKind, readContextHeader, readContextHeaderFromBase64 } from '$shared/utils/context-document';
import { getModelsByEngine, registerModels } from '$shared/constants/engines';
import { debug } from '$shared/utils/logger';
import { FOLDER_MEDIA_TYPE } from '$shared/constants/attachments';
import { deliversInline, INLINE_IMAGE_TYPES } from '$shared/utils/attachment-delivery';
import { blobSize, copyForChat, hasBlob, isBlobId, putBlob, readBlob, readBlobHead, readFolder, recordUse } from './attachment-store';
import { allSkillDirs } from '$backend/skills/locations';
import { getSubagentsRootDir } from '$backend/subagents/store';

export { ATTACHMENTS_DIR } from './attachment-store';

/** A model's catalog entry — from the registry, filling it on first use. */
export async function findModel(engine: EngineType, modelId: string): Promise<EngineModel | undefined> {
	let models = getModelsByEngine(engine);
	if (models.length === 0) {
		try {
			const { initializeEngine } = await import('$backend/engine');
			models = await (await initializeEngine(engine)).getAvailableModels();
			registerModels(engine, models);
		} catch (error) {
			debug.warn('chat', 'Could not load models to check attachment support:', error);
		}
	}
	return models.find((model) => model.engine.model.id === modelId);
}

/**
 * Media types an engine turned away inline for a model, learned when it did
 * (see stream-manager). The catalogs and the measured tables can be wrong for
 * a provider nobody measured; one refusal is enough to stop offering it.
 */
const refused = new Map<string, Set<string>>();

function refusalKey(engine: EngineType, modelId: string): string {
	return `${engine}\u0000${modelId}`;
}

export function rememberRefused(engine: EngineType, modelId: string, mediaTypes: Iterable<string>): void {
	const key = refusalKey(engine, modelId);
	const known = refused.get(key) ?? new Set<string>();
	for (const mediaType of mediaTypes) known.add(mediaType);
	refused.set(key, known);
}

/**
 * Whether an engine error says it would not take an inline file, in the words
 * the SDKs use: "'file part media type video/mp4' functionality not
 * supported", "Only images and PDF file parts are supported", "Non-image file
 * content parts", "Could not process image". Only asked about a turn that
 * carried inline files and failed before answering.
 */
export function refusedInline(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? '');
	return /media type|mime|file (part|content)|image|audio|video|pdf|document|attachment|modalit/i.test(message)
		&& /not supported|unsupported|(does not|doesn't|do not|cannot|can't|could not) (support|accept|process|read)|are supported|invalid/i.test(message);
}

/** Whether a file goes to this engine and model inline: the shared rule, minus what it refused. */
export function goesInline(engine: EngineType, modelId: string, model: EngineModel | undefined, mediaType: string, size: number): boolean {
	if (refused.get(refusalKey(engine, modelId))?.has(mediaType)) return false;
	return deliversInline(engine, model, mediaType, size);
}

export function base64Size(data: string): number {
	const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
	return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * An inline attachment as a saved file, for when it can no longer ride inline:
 * the engine refused it, or the engine a chat moves to cannot carry it. Kept
 * once in the attachment store and copied into this chat's own folder, so a
 * later handoff of the same branch finds the copy already there.
 */
export function savedCopy(root: string, chatSessionId: string, block: ImageBlock | DocumentBlock): FileBlock | null {
	try {
		const { blob, size } = block.blob && hasBlob(block.blob) ? { blob: block.blob, size: blobSize(block.blob) } : putBlob(Buffer.from(block.data, 'base64'));
		const title = block.title?.trim() || null;
		const path = copyForChat(root, chatSessionId, blob, title, block.mediaType);
		recordUse(chatSessionId, [blob]);
		return { type: 'file', mediaType: block.mediaType, title, size, path, blob, ...(block.index && { index: block.index }) };
	} catch (error) {
		debug.warn('chat', 'Saving an attachment failed:', error);
		return null;
	}
}

/**
 * An engine prompt with every inline attachment swapped for a saved file and
 * its label, and the media types that moved. What a turn is retried with when
 * the engine turned an inline file away.
 */
export function inlineAsFiles(content: UserContentBlock[], root: string, chatSessionId: string): { content: UserContentBlock[]; moved: string[] } {
	const result: UserContentBlock[] = [];
	const moved: string[] = [];
	for (const block of content) {
		if ((block.type !== 'image' && block.type !== 'document') || !block.data) {
			result.push(block);
			continue;
		}
		moved.push(block.mediaType);
		// labelAttachments put the inline label just before it; the saved label replaces it.
		const inlineLabel = `[${attachmentLabel({ index: block.index ?? 0, title: block.title, mediaType: block.mediaType, size: base64Size(block.data) })}]`;
		const previous = result[result.length - 1];
		if (block.index && previous?.type === 'text' && previous.text === inlineLabel) result.pop();
		const file = savedCopy(root, chatSessionId, block);
		const name = block.title?.trim() ? `"${block.title.trim()}"` : block.mediaType;
		if (!file) {
			result.push({ type: 'text', text: `[Attachment ${block.index ? `@${block.index} ` : ''}${name} could not be saved.]` });
		} else if (block.index) {
			result.push(...labelAttachments([file], root));
		} else {
			result.push({ type: 'text', text: `[Attachment ${name} (${block.mediaType}, ${formatBytes(file.size)}), saved at ${displayPath(file.path, root)}]` });
		}
	}
	return { content: result, moved };
}

/**
 * Keep what the model reads inline; give the chat its own copy of the rest
 * and keep a `file` block saying where it is. Every attachment is numbered in
 * the order it was attached — the `@N` the user writes about it.
 *
 * Files from the web arrive already uploaded (a `file` block naming a stored
 * file by `blob`); snapshots and files from chat apps arrive as bytes and are
 * stored here. Either way the stored file is the original and the chat's copy
 * is what the engine works on.
 */
export async function normalizeAttachments(request: StreamRequest, root: string): Promise<StreamRequest> {
	const content = (request.prompt as { content?: unknown })?.content;
	if (!Array.isArray(content)) return request;
	if (!content.some(isAttachment)) return request;

	const { type: engine, model: { id: modelId } } = request.engine;
	const chatSessionId = request.chatSessionId;
	const model = await findModel(engine, modelId);
	const normalized: unknown[] = [];
	const used: string[] = [];
	let index = 0;

	/** A stored file: inline when it goes inline, otherwise this chat's copy. */
	const fromStore = (blob: string, mediaType: string, title: string | null, source: ContextSource | null): unknown => {
		if (!hasBlob(blob)) {
			return { type: 'text', text: `[Attachment @${index} "${title ?? 'attachment'}" is no longer stored. Attach it again.]` };
		}
		used.push(blob);
		const folder = mediaType === FOLDER_MEDIA_TYPE ? readFolder(blob) : null;
		const size = folder ? folder.entries.reduce((total, entry) => total + entry.size, 0) : blobSize(blob);
		if (!folder && !source && goesInline(engine, modelId, model, mediaType, size)) {
			const data = readBlob(blob).toString('base64');
			const kind = (INLINE_IMAGE_TYPES as readonly string[]).includes(mediaType) ? 'image' : 'document';
			return { type: kind, mediaType, data, title, index, blob };
		}
		const path = copyForChat(root, chatSessionId, blob, title, mediaType);
		return { type: 'file', mediaType, title, size, path, index, blob, ...(source && { source }) } satisfies FileBlock;
	};

	/** Whether a mentioned task is to be worked on is said by the message, not by the snapshot. */
	const asSent = (source: ContextSource | null, block: object): ContextSource | null =>
		source?.noteId && (block as { referenceOnly?: unknown }).referenceOnly === true ? { ...source, referenceOnly: true } : source;

	for (const block of content) {
		if (!isAttachment(block)) {
			normalized.push(block);
			continue;
		}
		index++;
		const mediaType = typeof block.mediaType === 'string' && block.mediaType ? block.mediaType : 'application/octet-stream';
		const title = typeof block.title === 'string' && block.title.trim() ? block.title.trim() : null;
		try {
			if (block.type === 'file') {
				if (!isBlobId(block.blob)) {
					normalized.push({ ...block, index });
					continue;
				}
				// A stored snapshot says what it is in its own header, like one sent as bytes.
				const source = mediaType === CONTEXT_MEDIA_TYPE && hasBlob(block.blob) ? storedContext(block.blob) : null;
				normalized.push(source && isReferenceKind(source.kind) ? referenceBlock(root, source, index) : fromStore(block.blob, mediaType, title, asSent(source, block)));
				continue;
			}
			if (typeof block.data !== 'string') {
				normalized.push({ ...block, index });
				continue;
			}
			const size = base64Size(block.data);
			const source = mediaType === CONTEXT_MEDIA_TYPE ? readContextHeaderFromBase64(block.data, mediaType) : null;
			if (source && isReferenceKind(source.kind)) {
				normalized.push(referenceBlock(root, source, index));
				continue;
			}
			if (!source && goesInline(engine, modelId, model, mediaType, size)) {
				normalized.push({ ...block, index });
				continue;
			}
			const { blob } = putBlob(Buffer.from(block.data, 'base64'));
			normalized.push(fromStore(blob, mediaType, title, asSent(source, block)));
		} catch (error) {
			debug.warn('chat', 'Saving an attachment failed:', error);
			const reason = error instanceof Error && /disk space/i.test(error.message) ? ` ${error.message}` : '';
			normalized.push({ type: 'text', text: `[Attachment @${index} "${title ?? 'attachment'}" could not be saved.${reason}]` });
		}
	}
	recordUse(chatSessionId, used);
	return { ...request, prompt: { ...request.prompt, content: normalized } as StreamRequest['prompt'] };
}

/** What a stored snapshot is, from its header; null for any other file. */
export function storedContext(blob: string): ContextSource | null {
	return readContextHeader(readBlobHead(blob, CONTEXT_HEADER_PROBE_BYTES));
}

/** Whether `path` is `dir` or inside it. */
function isWithin(path: string, dir: string): boolean {
	const base = resolve(dir);
	return path === base || path.startsWith(base + sep);
}

/** Whether `path` is in one of the folders skills live in on this machine. */
function inSkillFolder(path: string): boolean {
	return allSkillDirs().some((dir) => isWithin(path, dir));
}

/**
 * Where a reference may point: the workspace, and for a skill or a subagent
 * also the folders they live in on this machine — the same files the skills
 * preamble and `uses:` already send the engine to.
 */
function referenceAllowed(absolute: string, root: string, source: ContextSource): boolean {
	if (isWithin(absolute, root)) return true;
	if (source.kind === 'skill') return inSkillFolder(absolute);
	if (source.kind === 'subagent') return isWithin(absolute, getSubagentsRootDir());
	return false;
}

/**
 * A mentioned project file, skill or subagent: the engine reads the file
 * itself. One that has gone since it was mentioned is said to be gone rather
 * than silently dropped.
 */
function referenceBlock(root: string, source: ContextSource, index: number): UserContentBlock {
	const absolute = source.path ? resolve(root, source.path) : null;
	const inside = !!absolute && referenceAllowed(absolute, root, source);
	if (absolute && inside && existsSync(absolute)) {
		let size = 0;
		try {
			size = statSync(absolute).size;
		} catch {
			// The size is only for the card.
		}
		return { type: 'file', mediaType: 'text/plain', title: basename(absolute), size, path: absolute, index, source };
	}
	const missing = source.kind === 'file' ? 'is no longer in the project' : 'is no longer installed';
	return { type: 'text', text: `[Attachment @${index} "${source.label}" ${missing}.]` };
}

type AttachmentLike = { type: 'image' | 'document' | 'file'; data?: unknown; mediaType?: unknown; title?: unknown; blob?: unknown };

function isAttachment(block: unknown): block is AttachmentLike {
	const type = (block as { type?: unknown } | null)?.type;
	return type === 'image' || type === 'document' || type === 'file';
}

/**
 * The skills on this machine a message mentions, by slug. A skill the
 * repository carries has no `uses:`, so only those are named.
 */
export function mentionedSkillSlugs(content: UserContentBlock[]): string[] {
	const slugs: string[] = [];
	for (const block of content) {
		if (block.type !== 'file' || block.source?.kind !== 'skill') continue;
		if (!inSkillFolder(block.path)) continue;
		const slug = basename(dirname(block.path));
		if (!slugs.includes(slug)) slugs.push(slug);
	}
	return slugs;
}

/** How the prompt names a file: its number, name, type and size. */
export function attachmentLabel(input: { index: number; title?: string | null; mediaType: string; size: number }): string {
	const name = input.title?.trim() ? `"${input.title.trim()}"` : 'a file';
	return `Attachment @${input.index}: ${name} (${input.mediaType || 'unknown type'}, ${formatBytes(input.size)})`;
}

/** A path as the engine, working in `root`, would write it. */
function displayPath(path: string, root: string): string {
	const inside = relative(root, path);
	if (!inside || inside.startsWith('..') || isAbsolute(inside)) return path;
	return `./${inside.split('\\').join('/')}`;
}

/** How the prompt names a mention: what it is a snapshot of, and when it was taken. */
export function contextLabel(input: { index: number; source: ContextSource }): string {
	const { source } = input;
	if (isReferenceKind(source.kind)) return `Attachment @${input.index}: ${CONTEXT_NOUNS[source.kind]} "${source.label}"`;
	const extra = [source.detail, source.capturedAt && `captured ${source.capturedAt}`].filter(Boolean).join(', ');
	return `Attachment @${input.index}: ${CONTEXT_NOUNS[source.kind]} "${source.label}"${extra ? ` (${extra})` : ''}`;
}

/** Said once, before the first mention: the snapshots are part of the request. */
export const CONTEXT_NOTE =
	'[The user attached snapshots of their workspace to this message, saved as files. Read the ones the message refers to before acting on it — they show what the user was looking at.]';

/**
 * What the engine is given for a user message. Every numbered attachment is
 * preceded by its label, and a saved file becomes a label saying where it is —
 * so `@3` in the text points at the same file for the model as for the user.
 * Engines that pull images out of the content keep the labels in the text, in
 * the same order. The saved message is left as it is: labels are for the
 * model, the timeline draws its own numbers.
 */
export function labelAttachments(content: UserContentBlock[], root: string): UserContentBlock[] {
	const labelled = content.some((block) => block.type === 'file' || ((block.type === 'image' || block.type === 'document') && block.index));
	if (!labelled) return content;

	const result: UserContentBlock[] = [];
	let noted = false;
	for (const block of content) {
		if (block.type === 'file' && block.source) {
			if (!noted && !isReferenceKind(block.source.kind)) {
				result.push({ type: 'text', text: CONTEXT_NOTE });
				noted = true;
			}
			const label = contextLabel({ index: block.index ?? 0, source: block.source });
			const path = displayPath(block.path, root);
			if (block.source.kind === 'skill') {
				result.push({ type: 'text', text: `[${label} — the user picked this skill for this request. Before doing anything else, read its instructions at ${path} and follow them.]` });
			} else if (block.source.kind === 'subagent') {
				result.push({ type: 'text', text: `[${label} — the user wants the matching part of this request handed to this subagent. Its definition is at ${path}: delegate to it if you can, otherwise read it and work the way it describes.]` });
			} else {
				const where = isReferenceKind(block.source.kind) ? 'at' : 'saved at';
				result.push({ type: 'text', text: `[${label}, ${where} ${path}]` });
			}
		} else if (block.type === 'file') {
			const label = attachmentLabel({ index: block.index ?? 0, title: block.title, mediaType: block.mediaType, size: block.size });
			result.push({ type: 'text', text: `[${label}, saved at ${displayPath(block.path, root)}]` });
		} else if ((block.type === 'image' || block.type === 'document') && block.index) {
			const label = attachmentLabel({ index: block.index, title: block.title, mediaType: block.mediaType, size: base64Size(block.data) });
			result.push({ type: 'text', text: `[${label}]` }, block);
		} else {
			result.push(block);
		}
	}
	return result;
}

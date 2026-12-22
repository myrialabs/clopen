/**
 * Clopen clipboard payload — the pure half.
 *
 * What matters is what a paste ends up saying: every file named once and
 * distinctly, its `@N` exactly where it sat, a long note turned into a file
 * whose images still point at the attachments, and a copy out of the chat
 * taking exactly the files its selection names.
 */

import { describe, it, expect } from 'bun:test';

import {
	chatMessageClip,
	chatTextClip,
	clipNoteHtml,
	clipPlainText,
	imagePlaceholder,
	inlineClipText,
	isLongNoteText,
	itemPlaceholder,
	LONG_NOTE_TEXT_CHARS,
	markdownFileContent,
	markdownFileName,
	messageClipParts,
	parseClipPayload,
	parseLegacyNotePayload,
	uniqueItemNames,
	type ClipItem,
	type ClipPayload,
	type ClipSource
} from './rich-clipboard';

function image(ref: string, name: string, imageId: string | null = `id-${ref}`): ClipItem {
	return { ref, name, mediaType: 'image/png', ...(imageId && { imageId }) };
}

function stored(name: string, blob: string, mediaType = 'application/pdf'): ClipSource {
	return { name, mediaType, blob };
}

function inline(markdown: string, items: ClipItem[], tokenFor: (ref: string) => string | null) {
	return inlineClipText({ markdown, items }, tokenFor);
}

describe('parseClipPayload', () => {
	it('reads back a payload it wrote', () => {
		const payload: ClipPayload = {
			version: 2,
			origin: 'chat',
			title: null,
			markdown: 'hello',
			html: '<div>hello</div>',
			items: [image('1', 'a.png')]
		};
		expect(parseClipPayload(JSON.stringify(payload))).toEqual(payload);
	});

	it('rejects anything that is not a version-2 payload', () => {
		expect(parseClipPayload('')).toBeNull();
		expect(parseClipPayload('not json')).toBeNull();
		expect(parseClipPayload(JSON.stringify({ version: 1, markdown: '', images: [] }))).toBeNull();
		expect(parseClipPayload(JSON.stringify({ version: 2, items: [] }))).toBeNull();
	});

	it('drops malformed items instead of failing the paste', () => {
		const raw = JSON.stringify({ version: 2, origin: 'note', markdown: 'x', items: [image('1', 'a.png'), { ref: 2 }, null] });
		expect(parseClipPayload(raw)?.items).toEqual([image('1', 'a.png')]);
	});

	it('still reads a copy from Notes made before the shared format', () => {
		const raw = JSON.stringify({
			version: 1,
			title: 'Plan',
			markdown: 'x ![a](clopen-note-image:1)',
			html: '',
			images: [{ ref: '1', imageId: 'i1', name: 'a.png', src: null }]
		});
		const payload = parseLegacyNotePayload(raw);
		expect(payload?.origin).toBe('note');
		expect(payload?.items).toEqual([{ ref: '1', name: 'a.png', mediaType: 'image/png', imageId: 'i1' }]);
		expect(inlineClipText(payload!, () => '@1')).toBe('x @1');
	});
});

describe('inlineClipText', () => {
	it('puts each token where its file was, spaced from the words', () => {
		const markdown = `Before${imagePlaceholder('1', 'a.png')}after\n${imagePlaceholder('2', 'b.png')}\nend`;
		const tokens: Record<string, string> = { '1': '@1', '2': '@2' };
		expect(inline(markdown, [], (ref) => tokens[ref] ?? null)).toBe('Before @1 after\n@2\nend');
	});

	it('names a file that could not be attached instead of losing it', () => {
		expect(inline(`See ${imagePlaceholder('1', 'chart.png')}`, [image('1', 'chart.png')], () => null)).toBe('See [image: chart.png]');
		const pdf: ClipItem = { ref: '1', name: 'spec.pdf', mediaType: 'application/pdf', blob: 'b' };
		expect(inline(`Read ${itemPlaceholder('1', 'spec.pdf', false)}`, [pdf], () => null)).toBe('Read [file: spec.pdf]');
	});

	it('survives brackets in a file name', () => {
		const markdown = `x ${imagePlaceholder('1', 'shot [final].png')} y`;
		expect(inline(markdown, [], () => '@1')).toBe('x @1 y');
	});
});

describe('uniqueItemNames', () => {
	it('keeps different files with the same name apart', () => {
		const names = uniqueItemNames([image('1', 'image.png'), image('2', 'image.png'), image('3', 'Image.png')]);
		expect([...names.values()]).toEqual(['image.png', 'image (2).png', 'Image (3).png']);
	});

	it('gives the same file one name wherever it appears', () => {
		const names = uniqueItemNames([image('1', 'a.png', 'same'), image('2', 'a.png', 'same')]);
		expect(names.get('1')).toBe('a.png');
		expect(names.get('2')).toBe('a.png');
	});

	it('names an unnamed image', () => {
		expect(uniqueItemNames([image('1', '  ')]).get('1')).toBe('image.png');
	});
});

describe('chatTextClip', () => {
	const sources = [stored('a.pdf', 'b1'), stored('shot.png', 'b2', 'image/png'), stored('c.zip', 'b3', 'application/zip')];

	it('leaves a copy naming no file to the browser', () => {
		expect(chatTextClip('just words @1', 0, 5, sources)).toBeNull();
		expect(chatTextClip('no files here', 0, 13, [])).toBeNull();
		expect(chatTextClip('abc', 1, 1, sources)).toBeNull();
	});

	it('takes the files whose whole token is selected, numbered afresh', () => {
		const text = 'compare @1 with @2 and @3';
		const clip = chatTextClip(text, text.indexOf('@2'), text.length, sources)!;
		expect(clip.items.map((item) => item.blob)).toEqual(['b2', 'b3']);
		expect(inlineClipText(clip, (ref) => `@${Number(ref) + 4}`)).toBe('@5 and @6');
	});

	it('does not take a token cut in half', () => {
		const text = 'see @12 now';
		expect(chatTextClip(text, 5, text.length, Array(12).fill(stored('x', 'b')))).toBeNull();
	});

	it('names the same file once however often the text does', () => {
		const text = '@1 and @1 again';
		const clip = chatTextClip(text, 0, 9, sources)!;
		expect(clip.items).toHaveLength(1);
		expect(inlineClipText(clip, () => '@7')).toBe('@7 and @7');
	});

	it('takes every file when the whole text is selected, also one no longer named', () => {
		const text = 'about @2';
		const clip = chatTextClip(text, 0, text.length, sources)!;
		expect(clip.items.map((item) => item.blob)).toEqual(['b2', 'b1', 'b3']);
		expect(inlineClipText(clip, (ref) => `@${ref}`)).toBe('about @1 @2 @3');
	});

	it('names a file whose bytes cannot be found instead of keeping a stray @N', () => {
		const clip = chatTextClip('@1 and @2', 0, 9, [{ name: 'gone.txt', mediaType: 'text/plain' }, sources[0]])!;
		expect(clipPlainText(clip)).toBe('[file: gone.txt] and [file: a.pdf]');
		expect(clip.items).toHaveLength(1);
	});

	it('reads as text with names in apps outside Clopen', () => {
		const clip = chatTextClip('look @2', 0, 7, sources)!;
		expect(clipPlainText(clip)).toBe('look [image: shot.png] [file: a.pdf] [file: c.zip]');
	});
});

describe('chatMessageClip', () => {
	it('copies a message of files only', () => {
		const clip = chatMessageClip('', [stored('a.pdf', 'b1'), stored('b.png', 'b2', 'image/png')])!;
		expect(clip.items).toHaveLength(2);
		expect(inlineClipText(clip, (ref) => `@${ref}`)).toBe('@1 @2');
	});

	it('is a plain copy when the message has no file', () => {
		expect(chatMessageClip('hello', [])).toBeNull();
	});
});

describe('messageClipParts', () => {
	it('numbers files the way the message shows them and keeps out the server note', () => {
		const parts = messageClipParts([
			{ type: 'image', mediaType: 'image/png', data: 'AAAA', title: 'a.png', index: 1 },
			{ type: 'file', mediaType: 'application/pdf', path: '/s/b.pdf', title: 'b.pdf', index: 2 },
			{
				type: 'file',
				mediaType: 'text/markdown',
				title: 'App.svelte',
				source: { kind: 'file', label: 'src/App.svelte', path: 'src/App.svelte', capturedAt: 'x' },
				index: 3
			},
			{ type: 'text', text: 'compare @1 @2 @3' },
			{ type: 'text', text: '[Attachment @2 could not be kept]' }
		]);
		expect(parts.text).toBe('compare @1 @2 @3');
		expect(parts.sources.map((source) => source?.name)).toEqual(['a.png', 'b.pdf', 'App.svelte']);
		expect(parts.sources[0]?.data).toBe('AAAA');
		expect(parts.sources[1]?.path).toBe('/s/b.pdf');
		expect(parts.sources[2]?.context?.path).toBe('src/App.svelte');
	});
});

describe('clipNoteHtml', () => {
	it('puts images in their line and other files by name, escaping the words', () => {
		const items: ClipItem[] = [
			{ ref: '1', name: 'a.png', mediaType: 'image/png', blob: 'b1' },
			{ ref: '2', name: 'b.pdf', mediaType: 'application/pdf', blob: 'b2' }
		];
		const markdown = `<x> ${itemPlaceholder('1', 'a.png')}\n\n${itemPlaceholder('2', 'b.pdf', false)}`;
		expect(clipNoteHtml(markdown, items)).toBe(
			'&lt;x&gt; <img data-clip-ref="1" alt="a.png"><br><br>[file: b.pdf]'
		);
	});
});

describe('long notes', () => {
	it('measures the words, not the image placeholders', () => {
		const words = 'a'.repeat(LONG_NOTE_TEXT_CHARS);
		expect(isLongNoteText(`${words}${imagePlaceholder('1', 'x'.repeat(200))}`)).toBe(false);
		expect(isLongNoteText(`${words}b`)).toBe(true);
	});

	it('writes the file with its title and images pointing at the attachments', () => {
		const markdown = `Intro\n${imagePlaceholder('1', 'a b.png')}\n${imagePlaceholder('2', 'gone.png')}`;
		const content = markdownFileContent(
			{ title: 'Sprint plan', markdown, items: [image('1', 'a b.png'), image('2', 'gone.png')] },
			new Map([['1', 'a b.png']])
		);
		expect(content).toBe('# Sprint plan\n\nIntro\n![a b.png](a%20b.png)\n[image: gone.png]\n');
	});

	it('names the file after the note, safely', () => {
		expect(markdownFileName('Sprint: plan/v2')).toBe('Sprint plan v2.md');
		expect(markdownFileName(null)).toBe('note.md');
		expect(markdownFileName('  ')).toBe('note.md');
	});
});

describe('clipPlainText', () => {
	it('reads as text in apps that cannot take the images', () => {
		expect(clipPlainText({ markdown: `Look ${imagePlaceholder('1', 'a.png')}`, items: [image('1', 'a.png')] })).toBe(
			'Look [image: a.png]'
		);
	});

	it('names a mention by what it is', () => {
		const note: ClipItem = {
			ref: '1',
			name: 'n.md',
			mediaType: 'text/markdown',
			blob: 'b',
			context: { kind: 'note', label: 'Plan', capturedAt: 'x' }
		};
		expect(clipPlainText({ markdown: itemPlaceholder('1', 'n.md', false), items: [note] })).toBe('[note: Plan]');
	});
});

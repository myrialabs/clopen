/**
 * Notes clipboard payload — the pure half.
 *
 * What matters is what a paste into the chat box ends up saying: every image
 * named once and distinctly, its `@N` exactly where it sat in the note, and a
 * long note turned into a file whose images still point at the attachments.
 */

import { describe, it, expect } from 'bun:test';

import {
	imagePlaceholder,
	inlineNoteText,
	isLongNoteText,
	LONG_NOTE_TEXT_CHARS,
	markdownFileContent,
	markdownFileName,
	notePlainText,
	parseNotePayload,
	uniqueImageNames,
	type NoteClipboardImage
} from './note-clipboard';

function image(ref: string, name: string, imageId: string | null = `id-${ref}`): NoteClipboardImage {
	return { ref, imageId, name, src: null };
}

describe('parseNotePayload', () => {
	it('reads back a payload it wrote', () => {
		const payload = { version: 1, title: 'Plan', markdown: 'hello', html: '<p>hello</p>', images: [image('1', 'a.png')] };
		expect(parseNotePayload(JSON.stringify(payload))).toEqual(payload as never);
	});

	it('rejects anything that is not a version-1 payload', () => {
		expect(parseNotePayload('')).toBeNull();
		expect(parseNotePayload('not json')).toBeNull();
		expect(parseNotePayload(JSON.stringify({ version: 2, markdown: '', images: [] }))).toBeNull();
		expect(parseNotePayload(JSON.stringify({ version: 1, images: [] }))).toBeNull();
	});

	it('drops malformed images instead of failing the paste', () => {
		const raw = JSON.stringify({ version: 1, markdown: 'x', images: [image('1', 'a.png'), { ref: 2 }, null] });
		expect(parseNotePayload(raw)?.images).toEqual([image('1', 'a.png')]);
	});
});

describe('inlineNoteText', () => {
	it('puts each token where its image was, spaced from the words', () => {
		const markdown = `Before${imagePlaceholder('1', 'a.png')}after\n${imagePlaceholder('2', 'b.png')}\nend`;
		const tokens: Record<string, string> = { '1': '@1', '2': '@2' };
		expect(inlineNoteText(markdown, (ref) => tokens[ref] ?? null)).toBe('Before @1 after\n@2\nend');
	});

	it('names an image that could not be attached instead of losing it', () => {
		expect(inlineNoteText(`See ${imagePlaceholder('1', 'chart.png')}`, () => null)).toBe('See [image: chart.png]');
	});

	it('survives brackets in an image name', () => {
		const markdown = `x ${imagePlaceholder('1', 'shot [final].png')} y`;
		expect(inlineNoteText(markdown, () => '@1')).toBe('x @1 y');
	});
});

describe('uniqueImageNames', () => {
	it('keeps different images with the same name apart', () => {
		const names = uniqueImageNames([image('1', 'image.png'), image('2', 'image.png'), image('3', 'Image.png')]);
		expect([...names.values()]).toEqual(['image.png', 'image (2).png', 'Image (3).png']);
	});

	it('gives the same image one name wherever it appears', () => {
		const names = uniqueImageNames([image('1', 'a.png', 'same'), image('2', 'a.png', 'same')]);
		expect(names.get('1')).toBe('a.png');
		expect(names.get('2')).toBe('a.png');
	});

	it('names an unnamed image', () => {
		expect(uniqueImageNames([image('1', '  ')]).get('1')).toBe('image.png');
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
		const content = markdownFileContent({ title: 'Sprint plan', markdown }, new Map([['1', 'a b.png']]));
		expect(content).toBe('# Sprint plan\n\nIntro\n![a b.png](a%20b.png)\n[image: gone.png]\n');
	});

	it('names the file after the note, safely', () => {
		expect(markdownFileName('Sprint: plan/v2')).toBe('Sprint plan v2.md');
		expect(markdownFileName(null)).toBe('note.md');
		expect(markdownFileName('  ')).toBe('note.md');
	});
});

describe('notePlainText', () => {
	it('reads as text in apps that cannot take the images', () => {
		expect(notePlainText({ markdown: `Look ${imagePlaceholder('1', 'a.png')}` })).toBe('Look [image: a.png]');
	});
});

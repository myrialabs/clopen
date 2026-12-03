import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zip } from '@myrialabs/zipkit';
import { isBinaryBytes } from './binary-sniff';
import { isTextFile } from './file-type-detection';

const encode = (text: string) => new TextEncoder().encode(text);

/** Deterministic noise — compressed data looks like this. */
function noise(length: number, seed = 7): Uint8Array {
	const bytes = new Uint8Array(length);
	let state = seed;
	for (let index = 0; index < length; index++) {
		state = (state * 1103515245 + 12345) & 0x7fffffff;
		bytes[index] = state >> 16;
	}
	return bytes;
}

function utf16le(text: string, bom: boolean): Uint8Array {
	const bytes = new Uint8Array((bom ? 2 : 0) + text.length * 2);
	let offset = 0;
	if (bom) {
		bytes[0] = 0xff;
		bytes[1] = 0xfe;
		offset = 2;
	}
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		bytes[offset + index * 2] = code & 0xff;
		bytes[offset + index * 2 + 1] = code >> 8;
	}
	return bytes;
}

describe('isBinaryBytes', () => {
	test('empty input is text', () => {
		expect(isBinaryBytes(new Uint8Array())).toBe(false);
	});

	test('ASCII source code is text', () => {
		expect(isBinaryBytes(encode('export const answer = 42;\n\tconsole.log(answer);\r\n'))).toBe(false);
	});

	test('UTF-8 in non-Latin scripts is text', () => {
		expect(isBinaryBytes(encode('こんにちは世界、これはテストです。\n'.repeat(50)))).toBe(false);
		expect(isBinaryBytes(encode('مرحبا بالعالم، هذا اختبار\n'.repeat(50)))).toBe(false);
		expect(isBinaryBytes(encode('Привет, мир! Ёлки-палки 🎉\n'.repeat(50)))).toBe(false);
	});

	test('a UTF-8 character cut at the end of the sample is still text', () => {
		const bytes = encode('日本語のテキスト'.repeat(400));
		expect(isBinaryBytes(bytes.subarray(0, 8191))).toBe(false);
	});

	test('UTF-16 with and without a BOM is text', () => {
		expect(isBinaryBytes(utf16le('Hello, world — plain text in UTF-16.\n'.repeat(10), true))).toBe(false);
		expect(isBinaryBytes(utf16le('Hello, world — plain text in UTF-16.\n'.repeat(10), false))).toBe(false);
	});

	test('Latin-1 and GBK text is text', () => {
		const latin1 = Uint8Array.from('Café crème, naïve résumé - déjà vu.\n'.repeat(20), (char) => char.charCodeAt(0));
		expect(isBinaryBytes(latin1)).toBe(false);
		// "Привет, мир" in Windows-1251: nearly every letter is a high byte.
		const cp1251 = Uint8Array.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x2c, 0x20, 0xec, 0xe8, 0xf0, 0x0a]);
		const russian = new Uint8Array(cp1251.length * 30);
		for (let index = 0; index < 30; index++) russian.set(cp1251, index * cp1251.length);
		expect(isBinaryBytes(russian)).toBe(false);
		// "你好，世界" in GBK, repeated with ASCII between.
		const gbk = Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7, 0x0a]);
		const repeated = new Uint8Array(gbk.length * 30);
		for (let index = 0; index < 30; index++) repeated.set(gbk, index * gbk.length);
		expect(isBinaryBytes(repeated)).toBe(false);
	});

	test('random and compressed bytes are binary', () => {
		expect(isBinaryBytes(noise(8192))).toBe(true);
		// High bytes only, no NULs — the case the old ≥0x80-is-text rule let through.
		expect(isBinaryBytes(noise(8192).map((byte) => byte | 0x80))).toBe(true);
	});

	test('NUL bytes and stray control characters mean binary', () => {
		expect(isBinaryBytes(encode('almost text\u0000here'))).toBe(true);
		expect(isBinaryBytes(encode('\u0001\u0002\u0003 header '.repeat(20)))).toBe(true);
	});

	test('known signatures are binary regardless of what follows', () => {
		expect(isBinaryBytes(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, ...encode('looks like text after the header')]))).toBe(true);
		expect(isBinaryBytes(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...encode('ole')]))).toBe(true);
		expect(isBinaryBytes(encode('SQLite format 3\u0000'))).toBe(true);
	});

	test('plain text that starts like a format header stays text', () => {
		expect(isBinaryBytes(encode('MZ is the name of this project.\n'))).toBe(false);
		expect(isBinaryBytes(encode('GIF89a is the format we export to.\n'))).toBe(false);
	});
});

describe('isTextFile', () => {
	test('ZIP-based files with unlisted extensions are binary', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'clopen-sniff-'));
		try {
			const archive = await zip([{ name: 'classes.dex', data: noise(200_000) }]);
			for (const name of ['app.apk', 'lib.aar', 'book.epub', 'plugin.vsix', 'no-extension']) {
				writeFileSync(join(dir, name), archive);
				expect(await isTextFile(join(dir, name))).toBe(false);
			}
			writeFileSync(join(dir, 'notes.txt'), 'Plain notes.\n');
			expect(await isTextFile(join(dir, 'notes.txt'))).toBe(true);
			writeFileSync(join(dir, 'Makefile'), 'all:\n\techo hi\n');
			expect(await isTextFile(join(dir, 'Makefile'))).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

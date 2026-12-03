import { describe, expect, test } from 'bun:test';
import { readFontInfo } from './font-info';

/** A minimal TrueType file with a `maxp` and a `name` table. */
function buildFont(names: Record<number, string>, glyphs: number): ArrayBuffer {
	const records = Object.entries(names).map(([id, text]) => ({ id: Number(id), bytes: text.split('').flatMap((char) => [0, char.charCodeAt(0)]) }));
	const storage = records.flatMap((record) => record.bytes);
	const nameTable = new Uint8Array(6 + records.length * 12 + storage.length);
	const nameView = new DataView(nameTable.buffer);
	nameView.setUint16(2, records.length);
	nameView.setUint16(4, 6 + records.length * 12);
	let offset = 0;
	records.forEach((record, index) => {
		const base = 6 + index * 12;
		nameView.setUint16(base, 3); // Windows
		nameView.setUint16(base + 2, 1); // Unicode BMP
		nameView.setUint16(base + 4, 0x409);
		nameView.setUint16(base + 6, record.id);
		nameView.setUint16(base + 8, record.bytes.length);
		nameView.setUint16(base + 10, offset);
		offset += record.bytes.length;
	});
	nameTable.set(storage, 6 + records.length * 12);

	const maxpTable = new Uint8Array(6);
	new DataView(maxpTable.buffer).setUint16(4, glyphs);

	const tables = [
		{ tag: 'maxp', data: maxpTable },
		{ tag: 'name', data: nameTable }
	];
	const headerSize = 12 + tables.length * 16;
	const total = headerSize + tables.reduce((sum, table) => sum + table.data.length, 0);
	const font = new Uint8Array(total);
	const view = new DataView(font.buffer);
	view.setUint32(0, 0x00010000);
	view.setUint16(4, tables.length);
	let position = headerSize;
	tables.forEach((table, index) => {
		const base = 12 + index * 16;
		for (let char = 0; char < 4; char++) view.setUint8(base + char, table.tag.charCodeAt(char));
		view.setUint32(base + 8, position);
		view.setUint32(base + 12, table.data.length);
		font.set(table.data, position);
		position += table.data.length;
	});
	return font.buffer;
}

describe('readFontInfo', () => {
	test('reads the family, style, version and glyph count', () => {
		const info = readFontInfo(buildFont({ 1: 'Clopen Sans', 2: 'Bold', 4: 'Clopen Sans Bold', 5: 'Version 2.1' }, 512));
		expect(info).toEqual({
			family: 'Clopen Sans',
			style: 'Bold',
			fullName: 'Clopen Sans Bold',
			version: 'Version 2.1',
			designer: null,
			glyphs: 512
		});
	});

	test('returns null for bytes that are not a plain font', () => {
		expect(readFontInfo(new TextEncoder().encode('wOF2 compressed').buffer as ArrayBuffer)).toBeNull();
		expect(readFontInfo(new ArrayBuffer(2))).toBeNull();
	});
});

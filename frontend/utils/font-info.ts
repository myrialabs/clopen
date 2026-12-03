/**
 * What a TrueType/OpenType font says about itself — family, style, version,
 * glyph count — read from its `name` and `maxp` tables. WOFF and WOFF2 wrap
 * their tables compressed, so only plain .ttf/.otf files are read.
 */

export interface FontInfo {
	family: string | null;
	style: string | null;
	fullName: string | null;
	version: string | null;
	designer: string | null;
	glyphs: number | null;
}

const NAME_IDS = { family: 1, style: 2, fullName: 4, version: 5, designer: 9 } as const;

function readTag(view: DataView, offset: number): string {
	return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

function decodeUtf16Be(view: DataView, offset: number, length: number): string {
	let text = '';
	for (let index = 0; index + 1 < length; index += 2) text += String.fromCharCode(view.getUint16(offset + index));
	return text;
}

function decodeLatin1(view: DataView, offset: number, length: number): string {
	let text = '';
	for (let index = 0; index < length; index++) text += String.fromCharCode(view.getUint8(offset + index));
	return text;
}

/** Null for anything that isn't a plain SFNT font, or that doesn't parse. */
export function readFontInfo(buffer: ArrayBuffer): FontInfo | null {
	try {
		const view = new DataView(buffer);
		const signature = view.getUint32(0);
		// 0x00010000 TrueType, 'OTTO' CFF, 'true' old Mac TrueType.
		if (signature !== 0x00010000 && signature !== 0x4f54544f && signature !== 0x74727565) return null;
		const tableCount = view.getUint16(4);
		const tables = new Map<string, number>();
		for (let index = 0; index < tableCount; index++) {
			const record = 12 + index * 16;
			tables.set(readTag(view, record), view.getUint32(record + 8));
		}

		const info: FontInfo = { family: null, style: null, fullName: null, version: null, designer: null, glyphs: null };
		const maxp = tables.get('maxp');
		if (maxp !== undefined) info.glyphs = view.getUint16(maxp + 4);

		const name = tables.get('name');
		if (name === undefined) return info;
		const count = view.getUint16(name + 2);
		const storage = name + view.getUint16(name + 4);
		const found = new Map<number, { text: string; windows: boolean }>();
		for (let index = 0; index < count; index++) {
			const record = name + 6 + index * 12;
			const platform = view.getUint16(record);
			const nameId = view.getUint16(record + 6);
			const length = view.getUint16(record + 8);
			const offset = storage + view.getUint16(record + 10);
			const windows = platform === 3 || platform === 0;
			if (!windows && platform !== 1) continue;
			// Prefer the Unicode (Windows) records over the Macintosh Roman ones.
			if (found.get(nameId)?.windows && !windows) continue;
			const text = windows ? decodeUtf16Be(view, offset, length) : decodeLatin1(view, offset, length);
			if (text.trim()) found.set(nameId, { text: text.trim(), windows });
		}
		for (const [key, nameId] of Object.entries(NAME_IDS) as [keyof typeof NAME_IDS, number][]) {
			info[key] = found.get(nameId)?.text ?? null;
		}
		return info;
	} catch {
		return null;
	}
}

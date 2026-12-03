/**
 * Whether a run of bytes is text a person can read, or raw binary.
 *
 * Pure and dependency-free, so the backend (Files panel), the SSH file
 * browser and the attachment viewer all decide the same way.
 *
 * The old rule counted every byte ≥ 0x80 as "probably UTF-8", which let
 * compressed data through: about half of a ZIP's bytes are ≥ 0x80, so an APK,
 * JAR or EPUB scored as text and was poured into the code editor. Here a high
 * byte only counts when it belongs to a well-formed multi-byte sequence —
 * UTF-8, or the double-byte legacy encodings (GBK, Big5, Shift_JIS, EUC-KR)
 * text in East Asia is still saved in. Random or compressed bytes break those
 * rules within a few dozen bytes; real text never does.
 */

/** How many leading bytes the verdict is based on. */
export const SNIFF_SAMPLE_BYTES = 8192;

/**
 * File signatures that are never text, whatever bytes follow. Only ones no
 * text file plausibly starts with — formats whose header is plain letters
 * (GIF8, wOFF…) carry NUL bytes soon after and are caught by those instead.
 */
const BINARY_SIGNATURES: readonly (readonly number[])[] = [
	[0x50, 0x4b, 0x03, 0x04], // ZIP — and everything built on it: apk, jar, docx, epub…
	[0x50, 0x4b, 0x05, 0x06], // empty ZIP
	[0x1f, 0x8b], // gzip
	[0x28, 0xb5, 0x2f, 0xfd], // zstd
	[0x42, 0x5a, 0x68], // bzip2
	[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], // xz
	[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], // 7z
	[0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], // rar
	[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], // OLE — doc, xls, ppt, msi
	[0x7f, 0x45, 0x4c, 0x46], // ELF
	[0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64
	[0xce, 0xfa, 0xed, 0xfe], // Mach-O 32
	[0xca, 0xfe, 0xba, 0xbe], // Mach-O universal / Java class
	[0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66], // SQLite
	[0x25, 0x50, 0x44, 0x46], // PDF
	[0x89, 0x50, 0x4e, 0x47], // PNG
	[0xff, 0xd8, 0xff] // JPEG
];

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
	if (bytes.length < signature.length) return false;
	for (let index = 0; index < signature.length; index++) {
		if (bytes[index] !== signature[index]) return false;
	}
	return true;
}

/** UTF-16 text: a BOM, or NULs falling almost only on one side of each pair. */
function looksLikeUtf16(bytes: Uint8Array): boolean {
	if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
		return true;
	}
	const pairs = Math.floor(Math.min(bytes.length, 512) / 2);
	if (pairs < 4) return false;
	let evenNulls = 0;
	let oddNulls = 0;
	for (let index = 0; index < pairs * 2; index += 2) {
		if (bytes[index] === 0) evenNulls++;
		if (bytes[index + 1] === 0) oddNulls++;
	}
	// ASCII-range UTF-16: one byte of every pair is NUL, the other never is.
	return (evenNulls >= pairs * 0.8 && oddNulls === 0) || (oddNulls >= pairs * 0.8 && evenNulls === 0);
}

/** Control characters that never appear in text (tab, newlines, form feed and ESC do). */
function isStrayControl(byte: number): boolean {
	return byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c && byte !== 0x0b && byte !== 0x1b;
}

/**
 * Length of the UTF-8 sequence starting at `index`, 0 when it is malformed,
 * or -1 when the sample ends mid-sequence (a cut, not an error).
 */
function utf8SequenceLength(bytes: Uint8Array, index: number): number {
	const lead = bytes[index];
	let length: number;
	if (lead >= 0xc2 && lead <= 0xdf) length = 2;
	else if (lead >= 0xe0 && lead <= 0xef) length = 3;
	else if (lead >= 0xf0 && lead <= 0xf4) length = 4;
	else return 0;
	for (let offset = 1; offset < length; offset++) {
		if (index + offset >= bytes.length) return -1;
		if ((bytes[index + offset] & 0xc0) !== 0x80) return 0;
	}
	return length;
}

/** Whether every high byte pairs up as a double-byte character (GBK, Big5, Shift_JIS, EUC-KR). */
function isDoubleByteText(bytes: Uint8Array): boolean {
	let index = 0;
	while (index < bytes.length) {
		const byte = bytes[index];
		if (byte < 0x80) {
			index++;
			continue;
		}
		// Half-width katakana in Shift_JIS stand alone.
		if (byte >= 0xa1 && byte <= 0xdf && (index + 1 >= bytes.length || bytes[index + 1] < 0x40)) {
			index++;
			continue;
		}
		if (byte < 0x81 || byte > 0xfe) return false;
		if (index + 1 >= bytes.length) return true;
		const trail = bytes[index + 1];
		if (trail < 0x40 || trail === 0x7f || trail === 0xff) return false;
		index += 2;
	}
	return true;
}

/**
 * Single-byte legacy text (Latin-1, Windows-1252, Windows-1251…): any byte
 * goes, but words are still separated by ASCII spaces and punctuation.
 * Binary that gets this far has no stray control characters, which only
 * deliberately all-high data manages — and that has no ASCII at all.
 */
function isSingleByteLegacyText(bytes: Uint8Array): boolean {
	let ascii = 0;
	for (const byte of bytes) if (byte >= 0x20 && byte < 0x7f) ascii++;
	return ascii / bytes.length >= 0.1;
}

/**
 * True when the bytes are binary. Pass the start of the file — the first
 * {@link SNIFF_SAMPLE_BYTES} are enough; longer input is cut to that.
 */
export function isBinaryBytes(input: Uint8Array): boolean {
	const bytes = input.length > SNIFF_SAMPLE_BYTES ? input.subarray(0, SNIFF_SAMPLE_BYTES) : input;
	if (bytes.length === 0) return false;
	if (startsWith(bytes, [0xef, 0xbb, 0xbf])) return false;
	if (BINARY_SIGNATURES.some((signature) => startsWith(bytes, signature))) return true;
	if (looksLikeUtf16(bytes)) return false;

	let strayControls = 0;
	for (const byte of bytes) {
		if (byte === 0) return true;
		if (isStrayControl(byte)) strayControls++;
	}
	if (strayControls / bytes.length > 0.02) return true;

	let validUtf8 = true;
	let index = 0;
	while (index < bytes.length) {
		if (bytes[index] < 0x80) {
			index++;
			continue;
		}
		const length = utf8SequenceLength(bytes, index);
		if (length === -1) break;
		if (length === 0) {
			validUtf8 = false;
			break;
		}
		index += length;
	}

	if (validUtf8) return false;
	return !(isDoubleByteText(bytes) || isSingleByteLegacyText(bytes));
}

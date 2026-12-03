/**
 * Delimited text (CSV, TSV) to rows, for the table preview. Follows RFC 4180:
 * quoted fields may hold the delimiter, line breaks and doubled quotes. The
 * delimiter is the one the first lines use most when the name doesn't say.
 */

const CANDIDATES = [',', ';', '\t', '|'] as const;

/** The delimiter a file uses: tab for TSV, else whichever the first lines split on most evenly. */
export function detectDelimiter(text: string, fileName = ''): string {
	if (/\.(tsv|tab)$/i.test(fileName)) return '\t';
	const sample = text.split(/\r?\n/, 10).filter((line) => line.length > 0);
	let best = ',';
	let bestScore = 0;
	for (const delimiter of CANDIDATES) {
		const counts = sample.map((line) => line.split(delimiter).length - 1);
		const min = Math.min(...counts);
		// A delimiter that appears the same number of times on every line wins.
		const score = min > 0 ? min * 10 - (Math.max(...counts) - min) : 0;
		if (score > bestScore) {
			bestScore = score;
			best = delimiter;
		}
	}
	return best;
}

export function parseDelimited(text: string, delimiter: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = '';
	let quoted = false;
	let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	while (index < text.length) {
		const char = text[index];
		if (quoted) {
			if (char === '"') {
				if (text[index + 1] === '"') {
					field += '"';
					index += 2;
					continue;
				}
				quoted = false;
			} else {
				field += char;
			}
			index++;
			continue;
		}
		if (char === '"' && field.length === 0) {
			quoted = true;
		} else if (char === delimiter) {
			row.push(field);
			field = '';
		} else if (char === '\n' || char === '\r') {
			row.push(field);
			rows.push(row);
			row = [];
			field = '';
			if (char === '\r' && text[index + 1] === '\n') index++;
		} else {
			field += char;
		}
		index++;
	}
	if (field.length > 0 || row.length > 0) {
		row.push(field);
		rows.push(row);
	}
	return rows;
}

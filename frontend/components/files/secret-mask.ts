/**
 * Where a file holds secrets, so the editor can cover them on screen.
 *
 * Only two things count, both decided without guessing:
 *
 *  - A dotenv file (.env, .env.local, .dev.vars…): every value in it. These
 *    exist to hold secrets. Config files that merely can (.npmrc, .pypirc)
 *    mostly hold settings the reader needs to see, and usually point at an
 *    environment variable for the token anyway.
 *  - A PRIVATE KEY block, in any file: its body is covered, the BEGIN/END
 *    lines stay so the reader still sees what the file is.
 *
 * Nothing else is inspected. Hunting for token-shaped strings in arbitrary
 * code would cover some secrets and miss others, and a mask that is right
 * only sometimes is worse than one whose reach is obvious.
 *
 * The text itself is never changed — the editor draws over these ranges — so
 * a covered file stays editable, undoable and commentable.
 */
import { isEnvFileName } from '$frontend/components/common/editor/monaco-languages';

/** A covered stretch of one line. Columns are 1-based, `endColumn` exclusive, as Monaco counts. */
export interface SecretRange {
	/** Ranges that open together: one per assignment, one per whole key block. */
	id: string;
	line: number;
	startColumn: number;
	endColumn: number;
}

/** Dotenv files not named `.env…` — Cloudflare Wrangler's local secrets. */
const DOTENV_FILES = new Set(['.dev.vars']);

/** `KEY=value`, `export KEY=value`, or the same commented out; group 1 runs up to the value. */
const ASSIGNMENT = /^(\s*(?:#\s*)?(?:export\s+)?[\w.[\]-]+\s*=\s*)(.*?)\s*$/;

const KEY_BEGIN = /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END = /^-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;

/** The file is a dotenv file, whose values are covered as a whole. */
export function isSecretFile(fileName: string): boolean {
	const name = (fileName.split(/[\\/]/).pop() ?? fileName).toLowerCase();
	return isEnvFileName(name) || DOTENV_FILES.has(name);
}

function assignmentSecret(line: string, lineNumber: number): SecretRange | null {
	const match = ASSIGNMENT.exec(line);
	if (!match || match[2].length === 0) return null;
	const start = match[1].length + 1;
	return { id: `line:${lineNumber}`, line: lineNumber, startColumn: start, endColumn: start + match[2].length };
}

/** Every stretch of `content` to cover, in line order. */
export function findSecretRanges(fileName: string, content: string): SecretRange[] {
	const dotenv = isSecretFile(fileName);
	const hasKey = content.includes('PRIVATE KEY');
	if (!dotenv && !hasKey) return [];

	const ranges: SecretRange[] = [];
	const lines = content.split('\n');
	let keyBlock: string | null = null;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index].replace(/\r$/, '');
		const lineNumber = index + 1;
		if (hasKey) {
			if (keyBlock) {
				if (KEY_END.test(line.trim())) {
					keyBlock = null;
				} else if (line.trim().length > 0) {
					ranges.push({ id: keyBlock, line: lineNumber, startColumn: 1, endColumn: line.length + 1 });
				}
				continue;
			}
			// A key quoted inside code ("-----BEGIN…\n…") still opens at the marker.
			const at = line.indexOf('-----BEGIN ');
			if (at >= 0 && KEY_BEGIN.test(line.slice(at))) {
				keyBlock = `key-block:${lineNumber}`;
				continue;
			}
		}
		const secret = dotenv ? assignmentSecret(line, lineNumber) : null;
		if (secret) ranges.push(secret);
	}
	return ranges;
}

/** A line of a key body: base64 and nothing else. */
const KEY_BODY_LINE = /^[A-Za-z0-9+/=]{16,}$/;

/**
 * The same text with every covered stretch replaced, for places that show
 * lines outside the editor (the change peek). A hunk is only a slice of the
 * file and may hold key-body lines without their BEGIN line, so where the file
 * is known to carry a key (`fileHasKey`), base64-only lines are covered too.
 */
export function maskSecretText(fileName: string, text: string, fileHasKey = false): string {
	const lines = text.split('\n');
	const cover = (line: string, start: number, end: number) =>
		line.slice(0, start - 1) + '•'.repeat(Math.min(end - start, 48)) + line.slice(end - 1);
	for (const range of [...findSecretRanges(fileName, text)].reverse()) {
		lines[range.line - 1] = cover(lines[range.line - 1], range.startColumn, range.endColumn);
	}
	if (fileHasKey) {
		for (let index = 0; index < lines.length; index++) {
			const trimmed = lines[index].trim();
			if (KEY_BODY_LINE.test(trimmed)) lines[index] = '•'.repeat(Math.min(trimmed.length, 48));
		}
	}
	return lines.join('\n');
}

/** The file carries a private key block somewhere. */
export function hasPrivateKey(content: string): boolean {
	return content.includes('PRIVATE KEY') && findSecretRanges('', content).length > 0;
}

/** Any of these versions of a file has something to cover — the test for offering Show secrets. */
export function hasSecrets(fileName: string, ...contents: string[]): boolean {
	return isSecretFile(fileName) || contents.some(hasPrivateKey);
}

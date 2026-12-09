/**
 * Editing a repository's ignore files, and reading which rule ignores a path.
 *
 * The lines themselves come from `$shared/utils/gitignore-pattern`, so the
 * menu can show the exact text before it is written.
 */

import { gitignoreEntry } from '$shared/utils/gitignore-pattern';

export { gitignoreEntry };

/**
 * The ignore file's content after adding `entry`, or null when the same line
 * is already there. Only an identical line counts: whether some broader
 * pattern already covers the path is git's call.
 */
export function withIgnoreEntry(current: string, entry: string): string | null {
	if (current.split(/\r?\n/).some((line) => line.trim() === entry)) return null;

	const separator = current.length === 0 || current.endsWith('\n') ? '' : '\n';
	return `${current}${separator}${entry}\n`;
}

/**
 * The `.gitignore` after adding `relativePath` as an anchored, exact entry,
 * or null when that entry is already there.
 */
export function withIgnoredPath(current: string, relativePath: string): string | null {
	return withIgnoreEntry(current, gitignoreEntry(relativePath));
}

/**
 * The ignore file's content without the rule `git check-ignore` reported at
 * `lineNumber` (1-based), or null when that line no longer holds `pattern` —
 * the file changed since it was read, and removing a different line would be
 * worse than removing none.
 */
export function withoutIgnoreRule(current: string, lineNumber: number, pattern: string): string | null {
	const lines = current.split('\n');
	const index = lineNumber - 1;
	if (index < 0 || index >= lines.length) return null;
	// check-ignore reports the pattern with surrounding whitespace trimmed;
	// the line in the file may still carry a `\r` or indentation.
	if (lines[index].replace(/\r$/, '').trim() !== pattern.trim()) return null;
	lines.splice(index, 1);
	return lines.join('\n');
}

/** One rule `git check-ignore -v` matched. */
export interface IgnoreMatch {
	/** The ignore file as git names it: repo-relative, or absolute for a global excludes file. */
	source: string;
	/** 1-based line in `source`. */
	line: number;
	pattern: string;
	/** The path that was checked. */
	path: string;
}

/**
 * Parse `git check-ignore -v -z` output: four NUL-terminated fields per path.
 * A negation (`!pattern`) is reported too — it is the rule that decided, but
 * what it decided is "not ignored", so it is dropped here.
 */
export function parseCheckIgnore(output: string): IgnoreMatch[] {
	const fields = output.split('\0');
	const matches: IgnoreMatch[] = [];
	for (let i = 0; i + 3 < fields.length; i += 4) {
		const [source, line, pattern, path] = fields.slice(i, i + 4);
		if (!source || !pattern || pattern.startsWith('!')) continue;
		matches.push({ source, line: Number(line) || 0, pattern, path });
	}
	return matches;
}

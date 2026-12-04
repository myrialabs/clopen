/**
 * Adding a path to a repository's `.gitignore`.
 *
 * The entry is anchored to the repository root (`/path`), so a same-named
 * file elsewhere in the tree is left alone, and the characters gitignore
 * reads as patterns are escaped, so `[draft].md` ignores that file rather
 * than `d.md`.
 */

/** A repo-relative path as a gitignore line that matches exactly that path. */
export function gitignoreEntry(relativePath: string): string {
	const clean = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
	const escaped = clean.replace(/[\\*?[\]]/g, '\\$&').replace(/ +$/, (spaces) => spaces.replace(/ /g, '\\ '));
	return `/${escaped}`;
}

/**
 * The `.gitignore` after adding `relativePath`, or null when the same entry is
 * already there. Only an identical line counts: whether some broader pattern
 * already covers the path is git's call, and an untracked file showing up in
 * the panel means none does.
 */
export function withIgnoredPath(current: string, relativePath: string): string | null {
	const entry = gitignoreEntry(relativePath);
	if (current.split(/\r?\n/).some((line) => line.trim() === entry)) return null;

	const separator = current.length === 0 || current.endsWith('\n') ? '' : '\n';
	return `${current}${separator}${entry}\n`;
}

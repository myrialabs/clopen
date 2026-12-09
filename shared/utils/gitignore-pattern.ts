/**
 * The gitignore lines Clopen writes when the user ignores a path.
 *
 * Shared because both ends need the exact same text: the backend writes it,
 * and the menu shows it ("Ignore `*.log`") so the user knows what will land in
 * the file before they pick it.
 */

/**
 * How wide an ignore reaches:
 * - `path` — this one path, anchored to the repository root (`/dist/`);
 * - `name` — anything with this name, at any depth (`node_modules/`);
 * - `extension` — every file ending in this extension (`*.log`).
 */
export type IgnorePatternKind = 'path' | 'name' | 'extension';

/** Escape the characters gitignore reads as glob syntax, so the text matches literally. */
function escapeGlob(text: string): string {
	return text
		.replace(/[\\*?[\]]/g, '\\$&')
		// Trailing spaces are stripped by git unless escaped.
		.replace(/ +$/, (spaces) => spaces.replace(/ /g, '\\ '));
}

/** A repo-relative path as a gitignore line that matches exactly that path. */
export function gitignoreEntry(relativePath: string): string {
	const clean = relativePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
	return `/${escapeGlob(clean)}`;
}

/**
 * The extension an "every `*.ext` file" rule would use, or null when the name
 * has none worth offering — `.env` is a name, not an extension.
 */
export function extensionOf(name: string): string | null {
	const dot = name.lastIndexOf('.');
	if (dot <= 0 || dot === name.length - 1) return null;
	return name.slice(dot + 1);
}

/** The last segment of a repo-relative path. */
export function baseNameOf(relativePath: string): string {
	return relativePath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() ?? '';
}

/**
 * The gitignore line for ignoring `relativePath` at the given reach, or null
 * when that reach does not apply (an extension rule for a folder, or for a
 * name without an extension). A folder gets a trailing `/`, so the rule only
 * ever matches a folder.
 */
export function ignoreEntryFor(relativePath: string, kind: IgnorePatternKind, isDirectory: boolean): string | null {
	const suffix = isDirectory ? '/' : '';
	if (kind === 'path') return `${gitignoreEntry(relativePath)}${suffix}`;

	const name = baseNameOf(relativePath);
	if (!name) return null;
	if (kind === 'name') {
		// A leading `#` would make a comment and a leading `!` a negation.
		const escaped = escapeGlob(name).replace(/^[#!]/, '\\$&');
		return `${escaped}${suffix}`;
	}

	if (isDirectory) return null;
	const extension = extensionOf(name);
	return extension ? `*.${escapeGlob(extension)}` : null;
}

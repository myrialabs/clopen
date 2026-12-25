/**
 * Paths of editor tabs.
 *
 * A tab is keyed by its file's absolute path. A buffer that was never saved
 * has none, so it carries `untitled:<name>` instead: a prefix no real path
 * has, which every place that would read, watch or blame the file checks.
 */

const UNTITLED_PREFIX = 'untitled:';

export function isUntitledPath(path: string | null | undefined): boolean {
	return !!path && path.startsWith(UNTITLED_PREFIX);
}

export function untitledName(path: string): string {
	return path.slice(UNTITLED_PREFIX.length);
}

/** The first free `untitled:Untitled-N` among the open tabs. */
export function nextUntitledPath(openPaths: Iterable<string>): string {
	const taken = new Set(openPaths);
	let index = 1;
	while (taken.has(`${UNTITLED_PREFIX}Untitled-${index}`)) index++;
	return `${UNTITLED_PREFIX}Untitled-${index}`;
}

function isAbsolutePath(path: string): boolean {
	return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path);
}

/** As the panel state stores it: relative to the project, or whole when it lies outside. */
export function toStoredTabPath(path: string, basePath: string): string {
	if (!basePath || !path.startsWith(basePath)) return path;
	const rest = path.slice(basePath.length);
	// `/work/app-2` starts with `/work/app` without being inside it.
	if (rest && !/^[\\/]/.test(rest) && !/[\\/]$/.test(basePath)) return path;
	return rest.replace(/^[\\/]/, '');
}

export function fromStoredTabPath(stored: string, basePath: string): string {
	if (isUntitledPath(stored) || isAbsolutePath(stored)) return stored;
	const separator = basePath.includes('\\') ? '\\' : '/';
	const normalized = separator === '\\' ? stored.replace(/\//g, '\\') : stored.replace(/\\/g, '/');
	return `${basePath}${separator}${normalized}`;
}

/** Why a file cannot be called this, or null when it can. */
export function fileNameProblem(name: string): string | null {
	const trimmed = name.trim();
	if (!trimmed) return 'Enter a file name.';
	if (/[\\/]/.test(trimmed)) return 'A file name cannot contain slashes. Pick the folder below.';
	if (trimmed === '.' || trimmed === '..') return 'That name is reserved.';
	return null;
}

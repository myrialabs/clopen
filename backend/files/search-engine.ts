/**
 * Project search — file names and file contents.
 *
 * What gets searched follows the file watcher's rules (`watch-ignore.ts`), so
 * search and Explorer agree on what is "generated": dependency stores, build
 * output and caches are skipped, everything a person or an agent edits is not.
 * There is no size or depth cap — a 15k-line `views.py` or a file twelve
 * folders down is found like any other. Binary files are recognised by their
 * content (a NUL byte near the start), with a short extension list only to
 * avoid opening images and archives at all.
 *
 * Results come out in walk order (folders first, then files, alphabetically —
 * the Explorer's order) even though files are read in parallel, so a client
 * that appends them as they arrive gets a list that never reshuffles.
 */

import { readdir, stat } from 'fs/promises';
import { basename, join } from 'path';
import { debug } from '$shared/utils/logger';
import { execGit } from '$backend/git/git-executor';
import { GeneratedDirClassifier, isIgnoredFileName, isIgnoredName } from './watch-ignore';

// ============================================================================
// Regex safety
// ============================================================================

// Heuristic patterns that indicate potential ReDoS risk:
// 1. Nested quantifiers: (a+)+, (.*)+, (a*)*,  (x{1,5})+
// 2. Alternation (with OR without quantifiers inside) under quantifier: (a|aa)+, (foo|foobar)+, (.*)+
// 3. Character classes with adjacent quantifiers: [a-z]*[a-z]+
const REDOS_PATTERNS = [
	/\(.*[+*?{].*\)[+*?{]/,          // nested quantifiers like (a+)+, (.*)+, or (x{1,5})+
	/\([^)]*\|[^)]*\)[+*?{]/,        // ANY alternation under quantifier: (a|aa)+, (foo|bar)+
	/\[[^\]]+\]\s*[+*?]\s*\[[^\]]+\]\s*[+*?]/,  // adjacent char-class quantifiers
];

// Maximum execution time for regex test (milliseconds)
const REGEX_TIMEOUT_MS = 100;

export function createSafeRegex(pattern: string, flags: string): RegExp | null {
	// Check against ReDoS heuristics
	for (const heuristic of REDOS_PATTERNS) {
		if (heuristic.test(pattern)) {
			debug.warn('file', 'ReDoS-risk pattern rejected:', pattern);
			return null;
		}
	}

	let regex: RegExp;
	try {
		regex = new RegExp(pattern, flags);
	} catch {
		debug.warn('file', 'Invalid regex pattern:', pattern);
		return null;
	}

	// Test execution time with a worst-case string to detect catastrophic backtracking
	const testString = 'a'.repeat(50);
	const startTime = Date.now();
	try {
		regex.test(testString);
		const elapsed = Date.now() - startTime;
		if (elapsed > REGEX_TIMEOUT_MS) {
			debug.warn('file', `ReDoS-risk pattern rejected (execution timeout: ${elapsed}ms):`, pattern);
			return null;
		}
	} catch (error) {
		debug.warn('file', 'Regex execution error:', pattern, error);
		return null;
	}

	return regex;
}

export interface ContentSearchOptions {
	caseSensitive?: boolean;
	wholeWord?: boolean;
	useRegex?: boolean;
	includePattern?: string;
	excludePattern?: string;
}

/**
 * The line matcher for a query, or null when a regex is invalid or unsafe.
 * Always global, so callers can walk every match on a line.
 */
export function buildSearchPattern(query: string, options: ContentSearchOptions = {}): RegExp | null {
	const flags = options.caseSensitive ? 'g' : 'gi';
	if (options.useRegex) {
		const source = options.wholeWord ? `\\b${query}\\b` : query;
		return createSafeRegex(source, flags);
	}
	let escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	if (options.wholeWord) escaped = `\\b${escaped}\\b`;
	try {
		return new RegExp(escaped, flags);
	} catch {
		return null;
	}
}

// ============================================================================
// Include / exclude filters
// ============================================================================

function parseFilterPattern(pattern?: string): string[] {
	if (!pattern) return [];
	return pattern.split(',').map((s) => s.trim()).filter(Boolean);
}

function matchesOne(normalized: string, pattern: string, allowDotPrefix: boolean): boolean {
	const p = pattern.replace(/\\/g, '/');
	// Directory prefix match
	if (p.endsWith('/') || (!p.includes('*') && !p.includes('.'))) {
		const dirPrefix = p.endsWith('/') ? p : p + '/';
		return normalized.startsWith(dirPrefix) || (allowDotPrefix && normalized.startsWith('./' + dirPrefix));
	}
	// Glob-like pattern (e.g., *.ts)
	if (p.startsWith('*.')) return normalized.endsWith(p.slice(1));
	// Exact or contains match
	return normalized.includes(p);
}

/** A compiled include/exclude pair; `matches` takes a project-relative path. */
export function createPathFilter(includePattern?: string, excludePattern?: string): (relativePath: string) => boolean {
	const includes = parseFilterPattern(includePattern);
	const excludes = parseFilterPattern(excludePattern);
	if (includes.length === 0 && excludes.length === 0) return () => true;
	return (relativePath) => {
		const normalized = relativePath.replace(/\\/g, '/');
		if (includes.length > 0 && !includes.some((p) => matchesOne(normalized, p, true))) return false;
		if (excludes.length > 0 && excludes.some((p) => matchesOne(normalized, p, false))) return false;
		return true;
	};
}

// ============================================================================
// Walking the project
// ============================================================================

export interface WalkedFile {
	/** Absolute path. */
	path: string;
	/** Project-relative, forward slashes. */
	relativePath: string;
}

export interface WalkedEntry extends WalkedFile {
	isDirectory: boolean;
}

function byName(a: string, b: string): number {
	const la = a.toLowerCase();
	const lb = b.toLowerCase();
	return la < lb ? -1 : la > lb ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Every searchable entry under `root`, depth first: a folder, then what is in
 * it (sub-folders first, then files, each by name — the Explorer's order).
 * Folders are only reported with `includeDirectories`, and only once they are
 * known not to be generated.
 *
 * Generated directories are pruned with the watcher's three layers. Symlinked
 * FILES are followed (a linked config is part of the project); symlinked
 * directories are not, which is what keeps a link loop from walking forever.
 */
export async function* walkProjectEntries(
	root: string,
	options: { signal?: AbortSignal; includeDirectories?: boolean } = {}
): AsyncGenerator<WalkedEntry> {
	const { signal, includeDirectories = false } = options;
	const classifier = new GeneratedDirClassifier(root);

	async function* walk(dir: string, rel: string, parentNames: string[] | null): AsyncGenerator<WalkedEntry> {
		if (signal?.aborted) return;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		const names = entries.map((e) => e.name);
		if (parentNames && (await classifier.isGenerated(dir, parentNames, names))) return;
		if (includeDirectories && rel) yield { path: dir, relativePath: rel, isDirectory: true };

		const dirs: string[] = [];
		const files: string[] = [];
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (!isIgnoredName(entry.name)) dirs.push(entry.name);
			} else if (entry.isFile()) {
				if (!isIgnoredFileName(entry.name)) files.push(entry.name);
			} else if (entry.isSymbolicLink()) {
				if (isIgnoredFileName(entry.name)) continue;
				try {
					if ((await stat(join(dir, entry.name))).isFile()) files.push(entry.name);
				} catch {
					// Dangling link
				}
			}
		}
		dirs.sort(byName);
		files.sort(byName);

		for (const name of dirs) {
			if (signal?.aborted) return;
			yield* walk(join(dir, name), rel ? `${rel}/${name}` : name, names);
		}
		for (const name of files) {
			if (signal?.aborted) return;
			yield { path: join(dir, name), relativePath: rel ? `${rel}/${name}` : name, isDirectory: false };
		}
	}

	yield* walk(root, '', null);
}

/** Every searchable file under `root`, in {@link walkProjectEntries} order. */
export async function* walkProjectFiles(root: string, signal?: AbortSignal): AsyncGenerator<WalkedFile> {
	for await (const entry of walkProjectEntries(root, { signal })) {
		yield { path: entry.path, relativePath: entry.relativePath };
	}
}

// ============================================================================
// Git-ignored classification
// ============================================================================

/**
 * A matcher for the paths the project's git repo ignores. Ignored files are
 * still searched — a sub-repo the project ignores is often exactly what the
 * user is looking for — they are only shown in their own section.
 *
 * One `git ls-files` call: `--directory` names a wholly ignored folder once.
 * Not a repo (or git missing) means nothing is ignored.
 */
export async function loadGitIgnoredMatcher(root: string): Promise<(relativePath: string) => boolean> {
	const files = new Set<string>();
	const dirs = new Set<string>();
	try {
		const result = await execGit(
			['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory', '--no-empty-directory'],
			root,
			{ timeout: 30_000, okExitCodes: [128] }
		);
		if (result.exitCode === 0) {
			for (const entry of result.stdout.split('\0')) {
				if (!entry) continue;
				const normalized = entry.replace(/\\/g, '/');
				if (normalized.endsWith('/')) dirs.add(normalized.slice(0, -1));
				else files.add(normalized);
			}
		}
	} catch (error) {
		debug.warn('file', 'Could not list git-ignored paths for search:', error);
	}

	if (files.size === 0 && dirs.size === 0) return () => false;
	return (relativePath) => {
		if (files.has(relativePath) || dirs.has(relativePath)) return true;
		if (dirs.size === 0) return false;
		let index = relativePath.indexOf('/');
		while (index !== -1) {
			if (dirs.has(relativePath.slice(0, index))) return true;
			index = relativePath.indexOf('/', index + 1);
		}
		return false;
	};
}

// ============================================================================
// Reading files
// ============================================================================

/** Extensions never worth opening — images, archives, media, fonts. */
const BINARY_EXTENSIONS = new Set([
	'.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.svg',
	'.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
	'.zip', '.tar', '.gz', '.bz2', '.7z', '.rar',
	'.exe', '.dll', '.so', '.dylib', '.bin',
	'.woff', '.woff2', '.ttf', '.eot', '.otf',
	'.mp3', '.mp4', '.wav', '.avi', '.mkv', '.flv',
	'.sqlite', '.db', '.lock'
]);

export function hasBinaryExtension(fileName: string): boolean {
	const dot = fileName.lastIndexOf('.');
	return dot > 0 && BINARY_EXTENSIONS.has(fileName.slice(dot).toLowerCase());
}

/** How far into a file the NUL-byte sniff looks — the same window git uses. */
const BINARY_SNIFF_BYTES = 8000;

export function looksBinary(bytes: Uint8Array): boolean {
	const end = Math.min(bytes.length, BINARY_SNIFF_BYTES);
	for (let i = 0; i < end; i++) {
		if (bytes[i] === 0) return true;
	}
	return false;
}

/**
 * Files up to this size are read whole (fast path). Bigger ones are streamed
 * line by line so memory stays bounded however large the file is.
 */
const WHOLE_READ_MAX_BYTES = 16 * 1024 * 1024;

/**
 * A large file's lines, streamed so memory stays bounded however big it is.
 * Yields nothing when the first chunk looks binary.
 */
async function* streamLines(path: string): AsyncGenerator<string> {
	const reader = Bun.file(path).stream().getReader();
	const decoder = new TextDecoder();
	let carry = '';
	let first = true;
	try {
		for (;;) {
			const { done, value: chunk } = await reader.read();
			if (done) break;
			if (first) {
				first = false;
				if (looksBinary(chunk)) return;
			}
			carry += decoder.decode(chunk, { stream: true });
			let start = 0;
			let newline = carry.indexOf('\n');
			while (newline !== -1) {
				yield carry.slice(start, newline);
				start = newline + 1;
				newline = carry.indexOf('\n', start);
			}
			carry = carry.slice(start);
		}
	} finally {
		// Stops the read when we leave early (binary file, cancelled search).
		await reader.cancel().catch(() => {});
	}
	carry += decoder.decode();
	yield carry;
}

// ============================================================================
// Content search
// ============================================================================

export interface CodeMatch {
	/** 1-based line number. */
	line: number;
	/** 1-based column in the ORIGINAL line — what the editor jumps to. */
	column: number;
	length: number;
	/** The line, clipped around the match so huge lines stay small on the wire. */
	text: string;
	/** 1-based column of the match within `text`. */
	previewColumn: number;
}

export interface CodeFileResult {
	file: string;
	relativePath: string;
	matches: CodeMatch[];
	totalMatches: number;
	ignored: boolean;
}

/** Characters kept before / after the start of a match in a preview line. */
const PREVIEW_BEFORE = 60;
const PREVIEW_AFTER = 180;

export function clipLine(line: string, index: number, length: number): { text: string; previewColumn: number; length: number } {
	if (line.length <= PREVIEW_BEFORE + PREVIEW_AFTER) {
		return { text: line.trimEnd(), previewColumn: index + 1, length };
	}
	const start = Math.max(0, index - PREVIEW_BEFORE);
	const end = Math.min(line.length, index + Math.max(length, PREVIEW_AFTER));
	const text = line.slice(start, end).trimEnd();
	return {
		text,
		previewColumn: index - start + 1,
		length: Math.min(length, text.length - (index - start))
	};
}

/**
 * Every match on one line, appended to `out` while it has room. Returns how
 * many matches the line holds (kept or not).
 */
function collectLineMatches(line: string, lineNumber: number, pattern: RegExp, out: CodeMatch[], room: number): number {
	pattern.lastIndex = 0;
	let count = 0;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(line)) !== null) {
		count++;
		if (out.length < room) {
			const clipped = clipLine(line, match.index, match[0].length);
			out.push({
				line: lineNumber,
				column: match.index + 1,
				length: clipped.length,
				text: clipped.text,
				previewColumn: clipped.previewColumn
			});
		}
		// Prevent infinite loop for zero-length matches
		if (match[0].length === 0) pattern.lastIndex++;
	}
	return count;
}

/**
 * Search one file. `room` caps how many matches are kept (the count is still
 * exact). Returns null for binary or unreadable files and files with no match.
 */
export async function searchFileContent(
	path: string,
	pattern: RegExp,
	room: number,
	precheck?: RegExp
): Promise<{ matches: CodeMatch[]; totalMatches: number } | null> {
	let size: number;
	try {
		size = (await stat(path)).size;
	} catch {
		return null;
	}

	const matches: CodeMatch[] = [];
	let totalMatches = 0;
	try {
		if (size <= WHOLE_READ_MAX_BYTES) {
			const bytes = await Bun.file(path).bytes();
			if (looksBinary(bytes)) return null;
			const text = new TextDecoder().decode(bytes);
			// Most files hold no match: one pass over the whole text settles it
			// without splitting into lines.
			if (precheck) {
				precheck.lastIndex = 0;
				if (!precheck.test(text)) return null;
			}
			const lines = text.split('\n');
			for (let i = 0; i < lines.length; i++) {
				totalMatches += collectLineMatches(lines[i], i + 1, pattern, matches, room);
			}
		} else {
			let lineNumber = 0;
			for await (const line of streamLines(path)) {
				lineNumber++;
				totalMatches += collectLineMatches(line, lineNumber, pattern, matches, room);
			}
		}
	} catch {
		return null;
	}

	return totalMatches > 0 ? { matches, totalMatches } : null;
}

/**
 * A whole-text test that never misses a line match, or undefined when no such
 * test is safe. Plain text is always safe. A regex gets `m` so `^`/`$` mean
 * line edges as they do per line — but a lookaround can see past a line's end
 * (`foo(?!\s)` matches at the end of a line, not before its newline), so a
 * regex with one is searched line by line without the shortcut.
 */
export function buildPrecheck(pattern: RegExp, useRegex: boolean): RegExp | undefined {
	if (useRegex && /\(\?[=!<]/.test(pattern.source)) return undefined;
	const flags = pattern.flags.replace('g', '') + (useRegex && !pattern.flags.includes('m') ? 'm' : '');
	return new RegExp(pattern.source, flags);
}

export type SearchEndReason = 'done' | 'limit' | 'cancelled';

export interface SearchProgress {
	scannedFiles: number;
	matchedFiles: number;
	totalMatches: number;
}

export interface SearchRunOptions<T> {
	signal?: AbortSignal;
	/** Stop once this many results (matches, or files for a name search) were reported. */
	maxResults?: number;
	/** Results in walk order, as soon as they and everything before them are known. */
	onResults: (results: T[], progress: SearchProgress) => void;
	/** Periodic counter update while nothing new matched. */
	onProgress?: (progress: SearchProgress) => void;
	/** Classifies a result as git-ignored. Defaults to {@link loadGitIgnoredMatcher}. */
	isIgnored?: (relativePath: string) => boolean;
}

export interface SearchSummary extends SearchProgress {
	reason: SearchEndReason;
}

export const MAX_SEARCH_RESULTS = 20_000;

/** Files read at the same time. Enough to hide disk latency, not enough to hog it. */
const READ_CONCURRENCY = 12;

/** How often a quiet search still tells the client it is alive. */
const PROGRESS_INTERVAL_MS = 150;

/**
 * Search file contents across the project, reporting results as they come.
 *
 * Files are read {@link READ_CONCURRENCY} at a time but reported strictly in
 * walk order: a finished file waits for the ones before it, so the list a
 * client builds never reorders.
 */
export async function runCodeSearch(
	root: string,
	query: string,
	options: ContentSearchOptions,
	run: SearchRunOptions<CodeFileResult>
): Promise<SearchSummary> {
	const pattern = buildSearchPattern(query, options);
	if (!pattern) throw new Error('Invalid or unsafe search pattern');
	// Shared by every file: both are only used synchronously (lastIndex is
	// reset per line), so parallel reads never interleave on them.
	const precheck = buildPrecheck(pattern, !!options.useRegex);
	const maxResults = run.maxResults ?? MAX_SEARCH_RESULTS;
	const filter = createPathFilter(options.includePattern, options.excludePattern);
	const isIgnored = run.isIgnored ?? (await loadGitIgnoredMatcher(root));

	const internal = new AbortController();
	const onOuterAbort = () => internal.abort();
	run.signal?.addEventListener('abort', onOuterAbort);
	const signal = internal.signal;

	const progress: SearchProgress = { scannedFiles: 0, matchedFiles: 0, totalMatches: 0 };
	let reason: SearchEndReason = 'done';
	let lastReport = Date.now();

	// Ordered hand-off: slot i holds file i's result once read.
	const slots = new Map<number, CodeFileResult | null>();
	let nextToReport = 0;
	let pending: CodeFileResult[] = [];

	const flushReady = () => {
		while (slots.has(nextToReport) && reason === 'done') {
			const result = slots.get(nextToReport)!;
			slots.delete(nextToReport);
			nextToReport++;
			progress.scannedFiles++;
			if (!result) continue;

			const room = maxResults - progress.totalMatches;
			if (result.matches.length > room) {
				result.matches = result.matches.slice(0, room);
			}
			progress.matchedFiles++;
			progress.totalMatches += result.matches.length;
			pending.push(result);
			if (progress.totalMatches >= maxResults) {
				reason = 'limit';
				internal.abort();
			}
		}
		const now = Date.now();
		if (pending.length > 0) {
			run.onResults(pending, { ...progress });
			pending = [];
			lastReport = now;
		} else if (now - lastReport >= PROGRESS_INTERVAL_MS) {
			run.onProgress?.({ ...progress });
			lastReport = now;
		}
	};

	const inflight = new Set<Promise<void>>();
	let sequence = 0;

	try {
		for await (const file of walkProjectFiles(root, signal)) {
			if (signal.aborted) break;
			if (!filter(file.relativePath)) continue;
			const name = basename(file.path);
			if (hasBinaryExtension(name)) continue;

			const index = sequence++;
			const task = searchFileContent(file.path, pattern, maxResults, precheck)
				.then((found) => {
					slots.set(
						index,
						found
							? {
								file: name,
								relativePath: file.relativePath,
								matches: found.matches,
								totalMatches: found.totalMatches,
								ignored: isIgnored(file.relativePath)
							}
							: null
					);
				})
				.catch(() => {
					slots.set(index, null);
				})
				.finally(() => {
					inflight.delete(task);
					flushReady();
				});
			inflight.add(task);
			if (inflight.size >= READ_CONCURRENCY) await Promise.race(inflight);
		}
		await Promise.all(inflight);
		flushReady();
	} finally {
		run.signal?.removeEventListener('abort', onOuterAbort);
	}

	if (reason === 'done' && run.signal?.aborted) reason = 'cancelled';
	return { ...progress, reason };
}

// ============================================================================
// File-name search
// ============================================================================

export interface NameFileResult {
	name: string;
	path: string;
	relativePath: string;
	type: 'file' | 'directory';
	size: number;
	/** Last modified, epoch milliseconds. */
	modified: number;
	ignored: boolean;
	/** Whether the query matched the name itself, or only the path around it. */
	match: 'name' | 'path';
}

/**
 * A name/path matcher for a file-search query. The query is split into words
 * (spaces and slashes); every word must appear, case-insensitively.
 *
 * - All words in the NAME → a `name` match.
 * - Otherwise, when the query has several words or a slash (`app/views`,
 *   `user controller`), all words somewhere in the PATH → a `path` match.
 *   A single word never matches by path alone: `app` would otherwise list
 *   every file under `app/`, which the `app` folder itself already stands for.
 */
export function createNameMatcher(query: string): (name: string, relativePath: string) => 'name' | 'path' | null {
	const trimmed = query.trim().toLowerCase();
	const words = trimmed.split(/[\s/\\]+/).filter(Boolean);
	const byPath = words.length > 1 || /[/\\]/.test(trimmed);
	if (words.length === 0) return () => null;
	return (name, relativePath) => {
		const lowerName = name.toLowerCase();
		if (words.every((word) => lowerName.includes(word))) return 'name';
		if (!byPath) return null;
		const lowerPath = relativePath.toLowerCase();
		return words.every((word) => lowerPath.includes(word)) ? 'path' : null;
	};
}

/** Search file and folder names, reporting results as they come. */
export async function runFileNameSearch(
	root: string,
	query: string,
	run: SearchRunOptions<NameFileResult>
): Promise<SearchSummary> {
	const matcher = createNameMatcher(query);
	const maxResults = run.maxResults ?? MAX_SEARCH_RESULTS;
	const isIgnored = run.isIgnored ?? (await loadGitIgnoredMatcher(root));

	const progress: SearchProgress = { scannedFiles: 0, matchedFiles: 0, totalMatches: 0 };
	let reason: SearchEndReason = 'done';
	let pending: NameFileResult[] = [];
	let lastReport = Date.now();

	const report = (force: boolean) => {
		const now = Date.now();
		if (pending.length > 0 && (force || now - lastReport >= PROGRESS_INTERVAL_MS)) {
			run.onResults(pending, { ...progress });
			pending = [];
			lastReport = now;
		} else if (pending.length === 0 && now - lastReport >= PROGRESS_INTERVAL_MS) {
			run.onProgress?.({ ...progress });
			lastReport = now;
		}
	};

	for await (const entry of walkProjectEntries(root, { signal: run.signal, includeDirectories: true })) {
		if (!entry.isDirectory) progress.scannedFiles++;
		const name = basename(entry.path);
		const match = matcher(name, entry.relativePath);
		if (match) {
			try {
				const info = await stat(entry.path);
				pending.push({
					name,
					path: entry.path,
					relativePath: entry.relativePath,
					type: entry.isDirectory ? 'directory' : 'file',
					size: entry.isDirectory ? 0 : info.size,
					modified: info.mtimeMs,
					ignored: isIgnored(entry.relativePath),
					match
				});
				progress.matchedFiles++;
				progress.totalMatches++;
			} catch {
				// Vanished between listing and stat
			}
			if (progress.totalMatches >= maxResults) {
				reason = 'limit';
				break;
			}
		}
		report(false);
	}
	report(true);

	if (reason === 'done' && run.signal?.aborted) reason = 'cancelled';
	return { ...progress, reason };
}

// ============================================================================
// Replace
// ============================================================================

export interface ReplaceResult {
	file: string;
	relativePath: string;
	replacements: number;
}

/**
 * The new text of a file after replacing every match, line by line — the same
 * line-scoped semantics the search used, so what was listed is what changes.
 * Returns null when nothing matched.
 */
export function replaceInText(text: string, pattern: RegExp, replaceWith: string): { text: string; replacements: number } | null {
	const lines = text.split('\n');
	let replacements = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		pattern.lastIndex = 0;
		let count = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(line)) !== null) {
			count++;
			if (match[0].length === 0) pattern.lastIndex++;
		}
		if (count > 0) {
			pattern.lastIndex = 0;
			lines[i] = line.replace(pattern, replaceWith);
			replacements += count;
		}
	}
	return replacements > 0 ? { text: lines.join('\n'), replacements } : null;
}

/** The files a replace would touch: same walk and filters as the search. */
export async function* walkSearchableTextFiles(
	root: string,
	options: ContentSearchOptions
): AsyncGenerator<WalkedFile> {
	const filter = createPathFilter(options.includePattern, options.excludePattern);
	for await (const file of walkProjectFiles(root)) {
		if (!filter(file.relativePath)) continue;
		if (hasBinaryExtension(basename(file.path))) continue;
		yield file;
	}
}

/**
 * A short-lived list of a project's files and folders, for the pickers that
 * rank paths as the user types: the command palette and the chat `@` picker.
 *
 * Built with the same walk as the Search panel (`search-engine.ts`), so every
 * place that finds a file agrees on what exists: files inside sub-repos and
 * git-ignored files are listed (ignored ones flagged, so they can rank lower),
 * generated folders are not. Reused for a few seconds so a burst of
 * keystrokes walks the disk once.
 */

import { dirname } from 'path';
import { bestFuzzyScore } from '$shared/utils/fuzzy';
import { loadGitIgnoredMatcher, walkProjectFiles } from './search-engine';

export interface ProjectIndex {
	/** Project-relative file paths, `/`-separated, in walk order. */
	files: string[];
	/** Every folder that holds a listed file, `/`-separated. */
	folders: string[];
	/** Whether the project's git repo ignores a path. */
	isIgnored: (relativePath: string) => boolean;
	/** True when the walk stopped at {@link MAX_INDEXED_FILES}. */
	truncated: boolean;
}

/** How long an index is reused between keystrokes. */
const INDEX_TTL_MS = 10_000;

/** A walk stops here — far past any real project, short of exhausting memory. */
export const MAX_INDEXED_FILES = 500_000;

const cache = new Map<string, { at: number; index: Promise<ProjectIndex> }>();

function foldersOf(files: string[]): string[] {
	const folders = new Set<string>();
	for (const file of files) {
		let dir = dirname(file);
		while (dir && dir !== '.' && !folders.has(dir)) {
			folders.add(dir);
			dir = dirname(dir);
		}
	}
	return [...folders];
}

async function buildIndex(root: string): Promise<ProjectIndex> {
	const [isIgnored, files] = await Promise.all([
		loadGitIgnoredMatcher(root),
		(async () => {
			const found: string[] = [];
			for await (const file of walkProjectFiles(root)) {
				found.push(file.relativePath);
				if (found.length >= MAX_INDEXED_FILES) break;
			}
			return found;
		})()
	]);
	return { files, folders: foldersOf(files), isIgnored, truncated: files.length >= MAX_INDEXED_FILES };
}

/** The project's index, rebuilt when older than {@link INDEX_TTL_MS}. */
export function getProjectIndex(root: string): Promise<ProjectIndex> {
	const now = Date.now();
	for (const [key, entry] of cache) {
		if (now - entry.at >= INDEX_TTL_MS) cache.delete(key);
	}
	const hit = cache.get(root);
	if (hit) return hit.index;
	const index = buildIndex(root);
	cache.set(root, { at: now, index });
	// A failed build must not be served for the rest of the TTL.
	index.catch(() => cache.delete(root));
	return index;
}

/** Forget a project's index (tests, or after a bulk change). */
export function forgetProjectIndex(root: string): void {
	cache.delete(root);
}

/**
 * How much a git-ignored path's score counts. Ignored files stay findable — a
 * sub-repo the project ignores is often exactly what is wanted — but a
 * project file with the same name comes first.
 */
const IGNORED_WEIGHT = 0.8;

/**
 * Keep what matches `query`, best first, at most `limit`. Ties go to the
 * shorter path (closer to the root), then to walk order.
 */
export function rankPaths<T>(
	items: T[],
	query: string,
	texts: (item: T) => string[],
	pathOf: (item: T) => string,
	isIgnored: (relativePath: string) => boolean,
	limit: number
): T[] {
	if (!query.trim()) return items.slice(0, limit);
	const scored: Array<{ item: T; order: number; score: number; length: number }> = [];
	for (let order = 0; order < items.length; order++) {
		const item = items[order];
		const raw = bestFuzzyScore(query, texts(item));
		if (raw <= 0) continue;
		const path = pathOf(item);
		scored.push({ item, order, score: isIgnored(path) ? raw * IGNORED_WEIGHT : raw, length: path.length });
	}
	scored.sort((a, b) => b.score - a.score || a.length - b.length || a.order - b.order);
	return scored.slice(0, limit).map((entry) => entry.item);
}

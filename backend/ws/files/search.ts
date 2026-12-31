/**
 * File search handlers.
 *
 * - `files:search-start` streams a Search-panel search (names or contents) to
 *   the requesting connection only: `files:search-results` batches, then one
 *   `files:search-done`. `files:search-cancel` (or a dropped connection) stops
 *   it on the server, not just on screen.
 * - `files:search-files` answers with the best-ranked files and folders in one reply, for
 *   the command palette. It ranks the shared project index
 *   (`backend/files/project-index`) — the same list the chat `@` picker uses.
 * - `files:replace-in-files` rewrites every match the search would list.
 *
 * The walking, matching and ignore rules live in `backend/files/search-engine`.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { debug } from '$shared/utils/logger';
import { ws } from '$backend/utils/ws';
import { requireWorkspaceRoot } from './path-access';
import { ensureDiskSpace } from '../../files/disk-space';
import { snapshotService } from '../../snapshot/snapshot-service';
import { getProjectIndex, rankPaths } from '$backend/files/project-index';
import { basename, join } from 'path';
import { stat } from 'fs/promises';
import {
	buildSearchPattern,
	replaceInText,
	runCodeSearch,
	runFileNameSearch,
	walkSearchableTextFiles,
	looksBinary,
	type CodeFileResult,
	type NameFileResult,
	type ReplaceResult,
	type SearchProgress
} from '$backend/files/search-engine';

export { createSafeRegex } from '$backend/files/search-engine';

// ============================================================================
// Live searches
// ============================================================================

interface LiveSearch {
	controller: AbortController;
	connectionId: string;
}

/** Running searches by client-chosen id. */
const liveSearches = new Map<string, LiveSearch>();

/** Connections that already stop their searches when they drop. */
const cleanupRegistered = new Set<string>();

/**
 * Results are coalesced for this long before being sent, so a search that
 * finds thousands of files sends tens of messages, not thousands.
 */
const BATCH_INTERVAL_MS = 80;

function cancelSearch(searchId: string): void {
	const live = liveSearches.get(searchId);
	if (!live) return;
	live.controller.abort();
	liveSearches.delete(searchId);
}

type StreamedResult =
	| { mode: 'code'; results: CodeFileResult[] }
	| { mode: 'files'; results: NameFileResult[] };

/** Buffers results and sends them in timed batches to one connection. */
function createBatcher(connectionId: string, searchId: string, mode: 'files' | 'code') {
	let buffer: Array<CodeFileResult | NameFileResult> = [];
	let latest: SearchProgress = { scannedFiles: 0, matchedFiles: 0, totalMatches: 0 };
	let timer: ReturnType<typeof setTimeout> | null = null;
	let dirty = false;

	const flush = () => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		if (!dirty) return;
		dirty = false;
		const payload = (
			mode === 'code'
				? { mode, results: buffer as CodeFileResult[] }
				: { mode, results: buffer as NameFileResult[] }
		) satisfies StreamedResult;
		buffer = [];
		ws.emit.connection(connectionId, 'files:search-results', {
			searchId,
			...payload,
			progress: latest
		});
	};

	const schedule = () => {
		dirty = true;
		if (!timer) timer = setTimeout(flush, BATCH_INTERVAL_MS);
	};

	return {
		add(results: Array<CodeFileResult | NameFileResult>, progress: SearchProgress) {
			buffer.push(...results);
			latest = progress;
			schedule();
		},
		progress(progress: SearchProgress) {
			latest = progress;
			schedule();
		},
		flush,
		dispose() {
			if (timer) clearTimeout(timer);
			timer = null;
		}
	};
}

// ============================================================================
// Schemas
// ============================================================================

const ProgressSchema = t.Object({
	scannedFiles: t.Number(),
	matchedFiles: t.Number(),
	totalMatches: t.Number()
});

const CodeMatchSchema = t.Object({
	line: t.Number(),
	column: t.Number(),
	length: t.Number(),
	text: t.String(),
	previewColumn: t.Number()
});

const CodeFileResultSchema = t.Object({
	file: t.String(),
	relativePath: t.String(),
	matches: t.Array(CodeMatchSchema),
	totalMatches: t.Number(),
	ignored: t.Boolean()
});

const NameFileResultSchema = t.Object({
	name: t.String(),
	path: t.String(),
	relativePath: t.String(),
	type: t.Union([t.Literal('file'), t.Literal('directory')]),
	size: t.Number(),
	modified: t.Number(),
	ignored: t.Boolean(),
	match: t.Union([t.Literal('name'), t.Literal('path')])
});

const FileSearchResultSchema = t.Object({
	name: t.String(),
	path: t.String(),
	relativePath: t.String(),
	type: t.Union([t.Literal('file'), t.Literal('directory')]),
	size: t.Number(),
	modified: t.Date()
});

/** How many ranked hits the one-shot `files:search-files` lookup returns. */
const QUICK_FILE_SEARCH_LIMIT = 50;

async function replaceInProject(
	root: string,
	searchQuery: string,
	replaceWith: string,
	options: Parameters<typeof buildSearchPattern>[1] & { includePattern?: string; excludePattern?: string }
): Promise<ReplaceResult[]> {
	const pattern = buildSearchPattern(searchQuery, options);
	if (!pattern) return [];

	const results: ReplaceResult[] = [];
	for await (const file of walkSearchableTextFiles(root, options)) {
		try {
			const bytes = await Bun.file(file.path).bytes();
			if (looksBinary(bytes)) continue;
			const replaced = replaceInText(new TextDecoder().decode(bytes), pattern, replaceWith);
			if (!replaced) continue;

			// Replacements can balloon a file's size (e.g. short pattern → long
			// replacement). Make sure the disk can take it before writing.
			ensureDiskSpace(file.path, Buffer.byteLength(replaced.text, 'utf8'));
			await Bun.write(file.path, replaced.text);
			results.push({
				file: file.relativePath.split('/').pop() ?? file.relativePath,
				relativePath: file.relativePath,
				replacements: replaced.replacements
			});
		} catch (error) {
			debug.error('file', `Error replacing in ${file.relativePath}:`, error);
		}
	}
	return results;
}

export const fileSearchHandler = createRouter()
	.http('files:search-files', {
		data: t.Object({
			project_path: t.String(),
			query: t.String()
		}),
		response: t.Array(FileSearchResultSchema)
	}, async ({ data }) => {
		const { project_path, query } = data;
		const { root } = requireWorkspaceRoot(project_path);

		if (!query || query.trim().length === 0) {
			return [];
		}

		// Ranked over the whole project, so the best match is returned however
		// late the walk reaches it — not just the first files found.
		// Files and folders are ranked together, so a folder that matches best
		// is not pushed past the end by every file inside it.
		const index = await getProjectIndex(root);
		const entries = [
			...index.folders.map((relativePath) => ({ relativePath, folder: true })),
			...index.files.map((relativePath) => ({ relativePath, folder: false }))
		];
		const ranked = rankPaths(
			entries,
			query,
			(entry) => [basename(entry.relativePath), entry.relativePath],
			(entry) => entry.relativePath,
			index.isIgnored,
			QUICK_FILE_SEARCH_LIMIT
		);
		const results = await Promise.all(ranked.map(async ({ relativePath, folder }) => {
			const path = join(root, relativePath);
			try {
				const info = await stat(path);
				return {
					name: basename(relativePath),
					path,
					relativePath,
					type: folder ? ('directory' as const) : ('file' as const),
					size: folder ? 0 : info.size,
					modified: info.mtime
				};
			} catch {
				// Deleted since the index was built
				return null;
			}
		}));
		return results.filter((result) => result !== null);
	})

	// Start a streamed search. Replies at once; results follow as events.
	.http('files:search-start', {
		data: t.Object({
			project_path: t.String(),
			search_id: t.String({ minLength: 1, maxLength: 100 }),
			mode: t.Union([t.Literal('files'), t.Literal('code')]),
			query: t.String(),
			case_sensitive: t.Optional(t.Boolean()),
			whole_word: t.Optional(t.Boolean()),
			use_regex: t.Optional(t.Boolean()),
			include_pattern: t.Optional(t.String()),
			exclude_pattern: t.Optional(t.String())
		}),
		response: t.Object({
			started: t.Boolean(),
			error: t.Optional(t.String())
		})
	}, async ({ data, conn }) => {
		const { root } = requireWorkspaceRoot(data.project_path);
		const query = data.query;
		if (!query.trim()) return { started: false, error: 'Enter a search query' };

		const connectionId = ws.getConnectionId(conn);
		if (!connectionId) return { started: false, error: 'Search needs a live connection' };

		const options = {
			caseSensitive: data.case_sensitive ?? false,
			wholeWord: data.whole_word ?? false,
			useRegex: data.use_regex ?? false,
			includePattern: data.include_pattern || undefined,
			excludePattern: data.exclude_pattern || undefined
		};
		if (data.mode === 'code' && !buildSearchPattern(query, options)) {
			return {
				started: false,
				error: options.useRegex
					? 'This regular expression is invalid or too slow to run safely'
					: 'This search cannot be run'
			};
		}

		// A reused id replaces the old run rather than racing it.
		cancelSearch(data.search_id);

		if (!cleanupRegistered.has(connectionId)) {
			cleanupRegistered.add(connectionId);
			ws.addCleanup(conn, () => {
				cleanupRegistered.delete(connectionId);
				for (const [id, live] of liveSearches) {
					if (live.connectionId === connectionId) cancelSearch(id);
				}
			});
		}

		const controller = new AbortController();
		const searchId = data.search_id;
		liveSearches.set(searchId, { controller, connectionId });
		const batcher = createBatcher(connectionId, searchId, data.mode);

		const run = {
			signal: controller.signal,
			onResults: (results: Array<CodeFileResult | NameFileResult>, progress: SearchProgress) =>
				batcher.add(results, progress),
			onProgress: (progress: SearchProgress) => batcher.progress(progress)
		};

		void (async () => {
			try {
				const summary = data.mode === 'code'
					? await runCodeSearch(root, query, options, run)
					: await runFileNameSearch(root, query, run);
				batcher.flush();
				ws.emit.connection(connectionId, 'files:search-done', {
					searchId,
					reason: summary.reason,
					progress: {
						scannedFiles: summary.scannedFiles,
						matchedFiles: summary.matchedFiles,
						totalMatches: summary.totalMatches
					}
				});
			} catch (error) {
				batcher.dispose();
				debug.error('file', 'Search failed:', error);
				ws.emit.connection(connectionId, 'files:search-done', {
					searchId,
					reason: 'error',
					error: error instanceof Error ? error.message : 'Search failed',
					progress: { scannedFiles: 0, matchedFiles: 0, totalMatches: 0 }
				});
			} finally {
				if (liveSearches.get(searchId)?.controller === controller) liveSearches.delete(searchId);
			}
		})();

		return { started: true };
	})

	.on('files:search-cancel', {
		data: t.Object({
			search_id: t.String()
		})
	}, async ({ data, conn }) => {
		const live = liveSearches.get(data.search_id);
		// Only the connection that started a search may stop it.
		if (live && live.connectionId === ws.getConnectionId(conn)) cancelSearch(data.search_id);
	})

	.emit('files:search-results', t.Union([
		t.Object({
			searchId: t.String(),
			mode: t.Literal('code'),
			results: t.Array(CodeFileResultSchema),
			progress: ProgressSchema
		}),
		t.Object({
			searchId: t.String(),
			mode: t.Literal('files'),
			results: t.Array(NameFileResultSchema),
			progress: ProgressSchema
		})
	]))

	.emit('files:search-done', t.Object({
		searchId: t.String(),
		reason: t.Union([t.Literal('done'), t.Literal('limit'), t.Literal('cancelled'), t.Literal('error')]),
		error: t.Optional(t.String()),
		progress: ProgressSchema
	}))

	.http('files:replace-in-files', {
		data: t.Object({
			project_path: t.String(),
			search_query: t.String(),
			replace_with: t.String(),
			case_sensitive: t.Optional(t.Boolean()),
			whole_word: t.Optional(t.Boolean()),
			use_regex: t.Optional(t.Boolean()),
			include_pattern: t.Optional(t.String()),
			exclude_pattern: t.Optional(t.String())
		}),
		response: t.Object({
			results: t.Array(t.Object({
				file: t.String(),
				relativePath: t.String(),
				replacements: t.Number()
			})),
			totalReplacements: t.Number(),
			totalFiles: t.Number()
		})
	}, async ({ data }) => {
		const {
			project_path,
			search_query,
			replace_with,
			case_sensitive = false,
			whole_word = false,
			use_regex = false,
			include_pattern,
			exclude_pattern
		} = data;
		const { root } = requireWorkspaceRoot(project_path);

		if (!search_query || search_query.trim().length === 0) {
			return { results: [], totalReplacements: 0, totalFiles: 0 };
		}

		const results = await snapshotService.asUser([root], () => replaceInProject(root, search_query, replace_with, {
			caseSensitive: case_sensitive,
			wholeWord: whole_word,
			useRegex: use_regex,
			includePattern: include_pattern,
			excludePattern: exclude_pattern
		}));

		const totalReplacements = results.reduce((sum, r) => sum + r.replacements, 0);

		return {
			results,
			totalReplacements,
			totalFiles: results.length
		};
	});

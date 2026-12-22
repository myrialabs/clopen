/**
 * Streamed project search for the Files panel.
 *
 * The server replies to `files:search-start` at once and then sends results
 * in batches (`files:search-results`) until one `files:search-done`. Events
 * are matched by a search id chosen here, so a stale search's late batches
 * can never leak into a newer one's list.
 */

import ws, { onWsStatus } from '$frontend/utils/ws';
import type { WSAPI } from '$backend/ws';

type ResultsEvent = WSAPI['server']['files:search-results'];
type DoneEvent = WSAPI['server']['files:search-done'];

export type CodeSearchFile = Extract<ResultsEvent, { mode: 'code' }>['results'][number];
export type NameSearchFile = Extract<ResultsEvent, { mode: 'files' }>['results'][number];
export type SearchProgress = ResultsEvent['progress'];

/** How a search ended. `interrupted` = the connection dropped mid-search. */
export type SearchEndReason = DoneEvent['reason'] | 'interrupted';

export interface StartSearchParams {
	projectPath: string;
	mode: 'files' | 'code';
	query: string;
	caseSensitive?: boolean;
	wholeWord?: boolean;
	useRegex?: boolean;
	includePattern?: string;
	excludePattern?: string;
}

export interface SearchStreamHandlers {
	onCodeResults?: (results: CodeSearchFile[], progress: SearchProgress) => void;
	onFileResults?: (results: NameSearchFile[], progress: SearchProgress) => void;
	onProgress?: (progress: SearchProgress) => void;
	onDone: (reason: SearchEndReason, progress: SearchProgress | null, error?: string) => void;
}

export interface SearchHandle {
	readonly id: string;
	/** Stop the search on the server. `onDone` is NOT called afterwards. */
	cancel(): void;
}

/** Start a streamed search. Results and the end arrive through `handlers`. */
export function startSearch(params: StartSearchParams, handlers: SearchStreamHandlers): SearchHandle {
	const id = crypto.randomUUID();
	let finished = false;

	const unsubscribers: Array<() => void> = [];
	const teardown = () => {
		finished = true;
		for (const off of unsubscribers) off();
		unsubscribers.length = 0;
	};
	const finish = (reason: SearchEndReason, progress: SearchProgress | null, error?: string) => {
		if (finished) return;
		teardown();
		handlers.onDone(reason, progress, error);
	};

	unsubscribers.push(
		ws.on('files:search-results', (event) => {
			if (finished || event.searchId !== id) return;
			if (event.mode === 'code') {
				if (event.results.length > 0) handlers.onCodeResults?.(event.results, event.progress);
				else handlers.onProgress?.(event.progress);
			} else if (event.results.length > 0) {
				handlers.onFileResults?.(event.results, event.progress);
			} else {
				handlers.onProgress?.(event.progress);
			}
		}),
		ws.on('files:search-done', (event) => {
			if (event.searchId !== id) return;
			finish(event.reason, event.progress, event.error);
		}),
		// The server stops a search when its connection drops, and a reconnect
		// is a new connection — nothing more will arrive for this id.
		onWsStatus((connected) => {
			if (!connected) finish('interrupted', null);
		})
	);

	ws.http('files:search-start', {
		project_path: params.projectPath,
		search_id: id,
		mode: params.mode,
		query: params.query,
		case_sensitive: params.caseSensitive,
		whole_word: params.wholeWord,
		use_regex: params.useRegex,
		include_pattern: params.includePattern,
		exclude_pattern: params.excludePattern
	}).then(
		(reply) => {
			if (!reply.started) finish('error', null, reply.error ?? 'Search failed');
		},
		(error: unknown) => {
			finish('error', null, error instanceof Error ? error.message : 'Search failed');
		}
	);

	return {
		id,
		cancel() {
			if (finished) return;
			teardown();
			ws.emit('files:search-cancel', { search_id: id });
		}
	};
}

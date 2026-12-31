/**
 * AI Changes Store
 *
 * What the current chat changed on disk, turn by turn. Drives the violet dot in
 * Files and Git, the AI gutter in the editor, and the Changes tab of the
 * checkpoint modal — one store so those three can never tell different stories.
 *
 * The data comes from checkpoint snapshots, NOT from Edit/Write tool calls.
 * Reading the transcript meant a change only counted when it arrived as a tool
 * the frontend recognised, which silently missed everything written through
 * Bash, apply_patch, a notebook edit, a formatter, or a sub-agent (whose tool
 * inputs are stripped on the wire). A snapshot is a gitignore-aware disk diff,
 * so it sees the result regardless of how it was produced — including a tool
 * that does not exist yet.
 *
 * The honest reading of a turn's file list is "changed while this turn ran",
 * which can include a file the user saved themselves mid-turn. Every label in
 * the UI says it that way rather than claiming authorship.
 *
 * Scope is the chat session being viewed: these markers exist to explain what
 * this conversation did, and they are cleared when the conversation changes.
 */

import { projectState } from '$frontend/stores/core/projects.svelte';
import { getSessionProcessState } from '$frontend/stores/core/app.svelte';
import { currentScopeKey } from '$frontend/stores/features/worktrees.svelte';
import ws, { onWsReconnect } from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import { showWarning } from '$frontend/stores/ui/notification.svelte';
import {
	indexTurnsByPath,
	turnIdOf,
	PENDING_TURN_ID,
	type TurnChanges,
	type NetFileChange,
	type TurnFileChange,
	type PathChanges
} from '$frontend/utils/ai-change-index';

export {
	PENDING_TURN_ID,
	turnIdOf as turnId,
	type TurnChanges,
	type NetFileChange,
	type TurnFileChange,
	type TurnFileStatus,
	type PathChanges,
	type AiMarkerState
} from '$frontend/utils/ai-change-index';

interface AiChangesState {
	/** Session these changes belong to; null when nothing is loaded. */
	sessionId: string | null;
	/** Settled turns, newest first, plus the in-flight turn when there is one. */
	turns: TurnChanges[];
	/** Absolute path → what happened to it. The panels' lookup table. */
	byPath: Map<string, PathChanges>;
	/**
	 * What the chat changed overall, netted across turns by the backend — a
	 * file edited in three turns is one file, and an edit undone by a later
	 * turn is no change. Includes the running turn while there is one.
	 */
	net: ChangeTotals;
	/** The files behind `net`, each once. */
	netFiles: NetFileChange[];
	/** Files the user took back on their own, which can still be redone. */
	undone: string[];
	loading: boolean;
}

export interface ChangeTotals {
	filesChanged: number;
	insertions: number;
	deletions: number;
}

const NO_CHANGES: ChangeTotals = { filesChanged: 0, insertions: 0, deletions: 0 };

export const aiChangesState = $state<AiChangesState>({
	sessionId: null,
	turns: [],
	byPath: new Map(),
	net: NO_CHANGES,
	netFiles: [],
	undone: [],
	loading: false
});

/** Net of the settled turns alone; the running turn's net replaces it while it runs. */
let settledNet: ChangeTotals = NO_CHANGES;
let settledFiles: NetFileChange[] = [];

// ========================================
// DERIVED INDEX
// ========================================

/** Rebuild the path index from the turn list. Turns are already newest-first. */
function reindex(): void {
	aiChangesState.byPath = indexTurnsByPath(
		aiChangesState.turns,
		projectState.currentProject?.path ?? ''
	);
}

/** Everything known about one absolute path, or null when it was untouched. */
export function aiChangesForPath(absolutePath: string): PathChanges | null {
	return aiChangesState.byPath.get(absolutePath) ?? null;
}

/** The turns that touched one path, newest first. */
export function turnsForPath(absolutePath: string): TurnChanges[] {
	return aiChangesState.byPath.get(absolutePath)?.turns ?? [];
}

// ========================================
// LOADING
// ========================================

/**
 * In-flight generation counter. A session switch while a fetch is in the air
 * must not let the old session's answer land on the new session's panels.
 */
let generation = 0;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
/** Counts reads of the running turn, so a slow one never replaces a newer one. */
let pendingReads = 0;
let pendingReading = false;
/** A file moved while the running turn was being read. */
let pendingAgain = false;
/** When the last read of the running turn ended, and how long it took. */
let lastPendingRead = { endedAt: 0, took: 0 };

/** Drop everything. Called when there is no session to describe. */
export function clearAiChanges(): void {
	generation++;
	if (pendingTimer) {
		clearTimeout(pendingTimer);
		pendingTimer = null;
	}
	aiChangesState.sessionId = null;
	aiChangesState.turns = [];
	aiChangesState.byPath = new Map();
	aiChangesState.net = NO_CHANGES;
	aiChangesState.netFiles = [];
	aiChangesState.undone = [];
	settledNet = NO_CHANGES;
	settledFiles = [];
	aiChangesState.loading = false;
}

/**
 * Load every settled turn of a session, then fold in whatever the running turn
 * has changed so far.
 */
export async function loadAiChanges(sessionId: string | null): Promise<void> {
	if (!sessionId) {
		clearAiChanges();
		return;
	}

	// Another chat's files must not stay on screen while these load.
	if (aiChangesState.sessionId !== sessionId) clearAiChanges();

	const mine = ++generation;
	aiChangesState.sessionId = sessionId;
	aiChangesState.loading = true;

	try {
		const response = await ws.http('snapshot:list-turn-changes', { sessionId });
		if (mine !== generation) return;

		aiChangesState.turns = response.turns.map((turn) => ({
			checkpointMessageId: turn.checkpointMessageId,
			turnIndex: turn.turnIndex,
			timestamp: turn.timestamp,
			promptText: turn.promptText,
			files: turn.files as TurnFileChange[]
		}));
		settledNet = response.net;
		settledFiles = response.netFiles;
		aiChangesState.net = settledNet;
		aiChangesState.netFiles = settledFiles;
		aiChangesState.undone = response.undone;
		reindex();
	} catch (error) {
		if (mine !== generation) return;
		debug.error('snapshot', 'Failed to load AI changes:', error);
		aiChangesState.turns = [];
		aiChangesState.byPath = new Map();
		settledNet = NO_CHANGES;
		settledFiles = [];
		aiChangesState.net = NO_CHANGES;
		aiChangesState.netFiles = [];
	} finally {
		if (mine === generation) aiChangesState.loading = false;
	}

	await readPendingChanges();
}

/**
 * Re-read the running turn's changes soon.
 *
 * A read already on its way is never pushed back: the trigger is the file
 * watcher, and an agent that keeps writing would keep postponing it until the
 * turn ends. One read runs at a time, and a slow one (a large project) is
 * followed by a pause in proportion, so following a turn stays cheap.
 */
function schedulePendingRead(): void {
	if (pendingTimer) return;
	if (pendingReading) {
		pendingAgain = true;
		return;
	}
	const rest = lastPendingRead.endedAt + lastPendingRead.took * PENDING_REST_FACTOR - Date.now();
	pendingTimer = setTimeout(() => {
		pendingTimer = null;
		pendingReading = true;
		const startedAt = Date.now();
		void readPendingChanges().finally(() => {
			const endedAt = Date.now();
			lastPendingRead = { endedAt, took: endedAt - startedAt };
			pendingReading = false;
			if (!pendingAgain) return;
			pendingAgain = false;
			schedulePendingRead();
		});
	}, Math.min(PENDING_REST_MAX_MS, Math.max(PENDING_DELAY_MS, rest)));
}

/**
 * The reply replaces the in-flight turn wholesale — it is a delta against the
 * same baseline every time, so merging would only let a reverted file linger.
 */
async function readPendingChanges(): Promise<void> {
	const sessionId = aiChangesState.sessionId;
	if (!sessionId) return;

	const mine = generation;
	const read = ++pendingReads;
	try {
		const response = await ws.http('snapshot:get-pending-changes', { sessionId });
		if (mine !== generation || read !== pendingReads) return;

		const settled = aiChangesState.turns.filter((turn) => turn.checkpointMessageId !== null);
		aiChangesState.net = response.net ?? settledNet;
		aiChangesState.netFiles = response.net ? response.netFiles : settledFiles;
		if (response.files.length === 0) {
			aiChangesState.turns = settled;
		} else {
			aiChangesState.turns = [
				{
					checkpointMessageId: null,
					turnIndex: null,
					timestamp: new Date().toISOString(),
					promptText: 'In progress',
					files: response.files as TurnFileChange[]
				},
				...settled
			];
		}
		reindex();
	} catch (error) {
		if (mine !== generation) return;
		// A turn in flight is the least important thing to be right about, and
		// the capture at turn end corrects it either way.
		debug.warn('snapshot', 'Failed to read pending AI changes:', error);
	}
}

// ========================================
// LIVE UPDATES
// ========================================

/** Lets the events of one write arrive together before the running turn is read. */
const PENDING_DELAY_MS = 250;
/** How long to rest after a read, as a multiple of how long it took. */
const PENDING_REST_FACTOR = 3;
const PENDING_REST_MAX_MS = 15_000;

let initialized = false;

/**
 * Subscribe to the two events that move this data, once per app.
 *
 * Deliberately app-level rather than panel-level: the Changes tab, the editor
 * gutter and the two panels all read this store, and tying its freshness to
 * whichever of them happened to be mounted is how the old indicators ended up
 * only updating when the chat panel was open.
 */
export function initAiChanges(): void {
	if (initialized) return;
	initialized = true;

	// A turn ended and its snapshot landed: the settled answer is now available
	// and replaces whatever the in-flight poll had guessed.
	ws.on('snapshot:captured', (payload: { chatSessionId: string }) => {
		if (payload.chatSessionId !== aiChangesState.sessionId) return;
		void loadAiChanges(aiChangesState.sessionId);
	});

	// A single file was undone or redone, here or on another device.
	ws.on('snapshot:file-undone', (payload: { chatSessionId: string }) => {
		if (payload.chatSessionId === aiChangesState.sessionId) void loadAiChanges(aiChangesState.sessionId);
	});

	// Files moved on disk. Only worth a request while this session is actually
	// running — otherwise the change is the user's own editing, which belongs to
	// no turn and must not light up an AI marker.
	ws.on('files:changed', (payload: { projectId: string; changes: unknown[] }) => {
		if (payload.projectId !== currentScopeKey()) return;
		if (payload.changes.length === 0) return;
		const sessionId = aiChangesState.sessionId;
		if (!sessionId || !getSessionProcessState(sessionId).isLoading) return;
		schedulePendingRead();
	});

	// A burst too large to list (or a rebuilt watcher) arrives as a resync.
	ws.on('files:resync', (payload: { projectId: string }) => {
		if (payload.projectId !== currentScopeKey()) return;
		const sessionId = aiChangesState.sessionId;
		if (!sessionId || !getSessionProcessState(sessionId).isLoading) return;
		schedulePendingRead();
	});

	// A checkpoint left out an ignored folder too big to keep (uploads, a
	// dataset). Said once, because restoring would not bring those files back.
	ws.on('snapshot:folders-skipped', (payload: { projectId: string; folders: string[] }) => {
		if (payload.projectId !== projectState.currentProject?.id) return;
		const folders = payload.folders.join(', ');
		const subject = payload.folders.length === 1 ? 'This folder holds' : 'These folders hold';
		showWarning(
			'Not kept in checkpoints',
			`${subject} more than 5,000 git-ignored files: ${folders}. Restoring a checkpoint won't bring them back. Add them to .clopenignore to hide this.`,
			12000
		);
	});

	// The files could not be listed when the turn began (another program held
	// the repository, a folder is unreadable), so there is nothing to undo to.
	ws.on('snapshot:not-recorded', (payload: { projectId: string }) => {
		if (payload.projectId !== projectState.currentProject?.id) return;
		showWarning(
			'File changes of this message are not recorded',
			'The project files could not be read when it started. Undo will not bring them back.',
			12000
		);
	});

	// Events sent while the socket was down reached nobody, so re-read rather
	// than waiting for the next unrelated write.
	onWsReconnect(() => {
		if (aiChangesState.sessionId) void loadAiChanges(aiChangesState.sessionId);
	});
}

// ========================================
// REVEAL
// ========================================

/**
 * Ask a viewer to focus one file's changes from a given turn.
 *
 * Keyed by (path, turn) rather than by a tool_use id: a turn exists for every
 * change regardless of which tool made it, and it survives a refetch, which a
 * position in a rebuilt list does not.
 */
export interface AiRevealRequest {
	absolutePath: string;
	turnId: string;
}

let revealListeners: Array<(request: AiRevealRequest) => void> = [];
let pendingReveal: AiRevealRequest | null = null;

export function requestAiReveal(absolutePath: string, turn: string): void {
	pendingReveal = { absolutePath, turnId: turn };
	for (const listener of revealListeners) listener(pendingReveal);
}

export function onAiReveal(listener: (request: AiRevealRequest) => void): () => void {
	revealListeners.push(listener);
	return () => {
		revealListeners = revealListeners.filter((l) => l !== listener);
	};
}

/** Consume a reveal aimed at this path, or null when it was meant elsewhere. */
export function consumeAiReveal(absolutePath: string): string | null {
	if (pendingReveal && pendingReveal.absolutePath === absolutePath) {
		const turn = pendingReveal.turnId;
		pendingReveal = null;
		return turn;
	}
	return null;
}

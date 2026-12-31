/**
 * Turn Changes Handler
 *
 * Everything the AI-change indicators and the checkpoint "Changes" tab read:
 * which files each turn of a chat touched, and the content on either side of
 * that change.
 *
 * Both are answered from checkpoint snapshots rather than from Edit/Write tool
 * calls — see backend/snapshot/turn-changes.ts for why that distinction is the
 * whole point. The one thing snapshots cannot answer is a turn that is still
 * running, which `snapshot:get-pending-changes` covers from the same baseline.
 *
 * Only checkpoints on the ACTIVE path are reported. After a restore, the
 * checkpoints that were undone no longer describe anything on disk, so keeping
 * their files in the list would mark files that carry no such change any more.
 * Active-path selection is done with the same helpers the timeline uses, so the
 * two views cannot disagree about which turns exist.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { isAbsolute, join, relative } from 'path';
import { access, readFile } from 'fs/promises';
import {
	messageQueries,
	sessionQueries,
	projectQueries,
	snapshotQueries
} from '../../database/queries';
import { loadMessage } from '$shared/utils/message-formatter';
import { blobStore } from '../../snapshot/blob-store';
import { blobLineStats } from '../../snapshot/line-stats';
import { blobFingerprints } from '../../snapshot/blob-fingerprints';
import { snapshotService } from '../../snapshot/snapshot-service';
import { redoSessionFiles, undoSessionFiles } from '../../snapshot/restore';
import { ws } from '$backend/utils/ws';
import { resolveSessionRoot } from '../../worktrees';
import { makeScopeKey } from '$shared/utils/workspace-scope';
import {
	buildTurnFiles,
	excerptPrompt,
	isOpaque,
	netChangeRuns,
	netFileChanges,
	statusOf,
	summariseTurnFiles,
	withoutUndoneFiles
} from '../../snapshot/turn-changes';
import type { TurnFileStatus } from '../../snapshot/turn-changes';
import {
	buildCheckpointTree,
	getCheckpointPathToRoot,
	findCheckpointForHead,
	extractMessageText
} from '../../snapshot/helpers';
import type { DatabaseMessage, SessionScopedChanges } from '$shared/types/database/schema';
import { debug } from '$shared/utils/logger';
import { requireSessionAccess, requireMessageAccess } from '../access';

/**
 * Longest prompt excerpt a turn row shows. Long enough that nearly every real
 * instruction arrives whole, short enough that a chat of them stays a list.
 */
const PROMPT_EXCERPT_LENGTH = 400;

const TURN_FILE_SCHEMA = t.Object({
	path: t.String(),
	oldPath: t.Optional(t.String()),
	status: t.Union([
		t.Literal('added'),
		t.Literal('modified'),
		t.Literal('deleted'),
		t.Literal('renamed')
	]),
	insertions: t.Number(),
	deletions: t.Number(),
	isBinary: t.Boolean(),
	contentAvailable: t.Boolean()
});

/** Parse a snapshot's stored changes, treating unreadable JSON as "no changes". */
export function parseSessionChanges(raw: unknown): SessionScopedChanges {
	if (typeof raw !== 'string' || raw === '') return {};
	try {
		return JSON.parse(raw) as SessionScopedChanges;
	} catch {
		return {};
	}
}

/** Read a blob as text, or null when it is missing or not text. */
export async function readTextBlob(hash: string): Promise<string | null> {
	if (!hash) return null;
	try {
		const buf = await blobStore.readBlob(hash);
		return isOpaque(buf) ? null : buf.toString('utf8');
	} catch {
		return null;
	}
}

async function pathExists(path: string): Promise<boolean> {
	return access(path).then(() => true, () => false);
}

/** Read a file on disk as text: `text` is null when it exists but is not text. */
async function readDiskText(path: string): Promise<{ exists: boolean; text: string | null }> {
	try {
		const buf = await readFile(path);
		return { exists: true, text: isOpaque(buf) ? null : buf.toString('utf8') };
	} catch {
		return { exists: false, text: null };
	}
}

/**
 * The checkpoints on a chat's active path, oldest first — the turns whose
 * changes are still on disk. Empty when the chat was restored to before its
 * first message.
 */
export function activeCheckpoints(sessionId: string): DatabaseMessage[] {
	const allMessages = messageQueries.getAllBySessionId(sessionId);
	if (allMessages.length === 0) return [];

	const { checkpoints, parentMap } = buildCheckpointTree(allMessages);
	if (checkpoints.length === 0) return [];

	const head = sessionQueries.getHead(sessionId);
	if (!head) return [];

	const checkpointIds = new Set(checkpoints.map((cp) => cp.id));
	const activeCheckpointId = findCheckpointForHead(head, allMessages, checkpointIds);
	if (!activeCheckpointId) return [];

	const byId = new Map(checkpoints.map((cp) => [cp.id, cp]));
	return getCheckpointPathToRoot(activeCheckpointId, parentMap)
		.map((id) => byId.get(id))
		.filter((cp): cp is DatabaseMessage => cp !== undefined);
}

const NET_FILE_SCHEMA = t.Composite([
	TURN_FILE_SCHEMA,
	t.Object({
		/** Names what the chat made of the file; another value once it changes again. */
		version: t.String()
	})
]);

/** The active path's changes, oldest first, without files the user took back on their own. */
function standingChanges(sessionId: string): SessionScopedChanges[] {
	const path = activeCheckpoints(sessionId);
	const undos = snapshotService.fileUndosByMessage(sessionId);
	return withoutUndoneFiles(
		path.map((checkpoint) => parseSessionChanges(snapshotQueries.getByMessageId(checkpoint.id)?.session_changes)),
		path.map((checkpoint) => undos.get(checkpoint.id))
	);
}

/** What the chat changed overall: its files, and the totals over them. */
async function netOf(changes: SessionScopedChanges[]) {
	const files = (await netFileChanges(changes, blobLineStats, blobFingerprints)).map(({ oldHash, newHash, ...file }) => ({
		...file,
		version: `${oldHash}:${newHash}`
	}));
	return { net: summariseTurnFiles(files), netFiles: files };
}

const NET_SCHEMA = t.Object({
	filesChanged: t.Number(),
	insertions: t.Number(),
	deletions: t.Number()
});

function announceFileUndo(sessionId: string): void {
	ws.emit.signedIn('snapshot:file-undone', { chatSessionId: sessionId });
}

export const changesHandler = createRouter()
	/**
	 * Every turn of a chat, newest first, with the files it changed.
	 */
	.http('snapshot:list-turn-changes', {
		data: t.Object({
			sessionId: t.String({ minLength: 1 })
		}),
		response: t.Object({
			turns: t.Array(
				t.Object({
					checkpointMessageId: t.String(),
					/** 1-based position on the active path — what "Turn 3" means. */
					turnIndex: t.Number(),
					timestamp: t.String(),
					promptText: t.String(),
					files: t.Array(TURN_FILE_SCHEMA)
				})
			),
			/** Net over the whole active path — what the chat changed, not the sum of its turns. */
			net: NET_SCHEMA,
			/** The files behind `net`, each once. */
			netFiles: t.Array(NET_FILE_SCHEMA),
			/** Files taken back on their own that nothing changed since; `snapshot:redo-files` returns them. */
			undone: t.Array(t.String())
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);

		const activePath = activeCheckpoints(data.sessionId);

		const turns = [];
		for (let i = 0; i < activePath.length; i++) {
			const checkpoint = activePath[i];
			const snapshot = snapshotQueries.getByMessageId(checkpoint.id);
			const changes = parseSessionChanges(snapshot?.session_changes);
			const files = await buildTurnFiles(changes, blobLineStats, blobFingerprints);

			turns.push({
				checkpointMessageId: checkpoint.id,
				turnIndex: i + 1,
				timestamp: checkpoint.created_at,
				promptText: excerptPrompt(
					extractMessageText(loadMessage(checkpoint)),
					PROMPT_EXCERPT_LENGTH
				) || 'Files only',
				files
			});
		}

		// Newest first: the turn a user wants to review is almost always the last
		// one, and scrolling to reach it is a tax on the common case.
		turns.reverse();
		const standing = standingChanges(data.sessionId);
		const undos = snapshotService.fileUndosByMessage(data.sessionId);
		const undone = activePath
			.flatMap((checkpoint) => Object.keys(undos.get(checkpoint.id) ?? {}))
			.filter((path) => !standing.some((changes) => path in changes));
		return { turns, ...(await netOf(standing)), undone: [...new Set(undone)] };
	})

	/**
	 * Both sides of one file's change in one turn.
	 *
	 * Replaces reading the file twice: the diff pane, the editor gutter and the
	 * revert action all need the same pair, and a single round-trip keeps them
	 * from disagreeing about which version they are looking at.
	 *
	 * Pass `messageId` for a settled turn, or `sessionId` for the turn that is
	 * still running — the running turn has no snapshot row yet, so its "before"
	 * comes from the live session baseline and its "after" from the file itself.
	 */
	.http('snapshot:read-turn-file', {
		data: t.Object({
			/** Checkpoint message id — the user message that opened the turn. */
			messageId: t.Optional(t.String({ minLength: 1 })),
			/** Session id — for the turn currently running. */
			sessionId: t.Optional(t.String({ minLength: 1 })),
			filePath: t.String(),
			/**
			 * Where the file was before, when the turn list reported it as a rename.
			 * Its old content is the "before" — without it a moved file would read
			 * as created from nothing.
			 */
			oldPath: t.Optional(t.String())
		}),
		response: t.Object({
			/** Text before the turn; '' when the turn created the file. */
			before: t.Union([t.String(), t.Null()]),
			/** Text after the turn; '' when the turn deleted it. */
			after: t.Union([t.String(), t.Null()]),
			status: t.Union([
				t.Literal('added'),
				t.Literal('modified'),
				t.Literal('deleted'),
				t.Literal('renamed'),
				t.Literal('unchanged')
			]),
			isBinary: t.Boolean()
		})
	}, async ({ data }) => {
		const unchanged = { before: null, after: null, status: 'unchanged' as const, isBinary: false };

		const sessionId = data.messageId
			? requireMessageAccess(data.messageId).session_id
			: data.sessionId;
		if (!sessionId) return unchanged;
		if (!data.messageId) requireSessionAccess(sessionId);

		const session = sessionQueries.getById(sessionId);
		const root = resolveSessionRoot(sessionId)?.path
			|| (session ? projectQueries.getById(session.project_id)?.path : null);
		if (!root) return unchanged;

		const toRelative = (path: string) =>
			(isAbsolute(path) ? relative(root, path) : path).replace(/\\/g, '/');
		const relativePath = toRelative(data.filePath);
		const oldRelativePath = data.oldPath ? toRelative(data.oldPath) : null;

		if (data.messageId) {
			const snapshot = snapshotQueries.getByMessageId(data.messageId);
			const changes = parseSessionChanges(snapshot?.session_changes);
			const change = changes[relativePath];
			if (!change) return unchanged;

			// A rename pairs this path's creation with the old path's deletion; any
			// other shape means the caller's turn list is stale, so read the path
			// on its own rather than invent a pairing.
			const source = oldRelativePath ? changes[oldRelativePath] : undefined;
			const renamed = !!source && !!source.oldHash && !source.newHash && !change.oldHash;
			const oldHash = renamed ? source.oldHash : change.oldHash;

			const before = oldHash ? await readTextBlob(oldHash) : '';
			const after = change.newHash ? await readTextBlob(change.newHash) : '';
			// A side that exists but read back as null is binary or gone; either way
			// there is no text to diff, and saying so beats an empty pane.
			return {
				before,
				after,
				status: renamed ? 'renamed' as const : statusOf(change.oldHash, change.newHash),
				isBinary:
					(oldHash !== '' && before === null) || (change.newHash !== '' && after === null)
			};
		}

		// Running turn: the baseline is the before, and the disk is the after.
		const baseline = snapshotService.getBaselineHash(sessionId, relativePath);
		if (!baseline.known) return unchanged;

		// A rename in flight: the old path's baseline is what the file was.
		if (oldRelativePath && !baseline.hash) {
			const source = snapshotService.getBaselineHash(sessionId, oldRelativePath);
			if (source.known && source.hash && !(await pathExists(join(root, oldRelativePath)))) {
				const before = await readTextBlob(source.hash);
				const current = await readDiskText(join(root, relativePath));
				if (current.exists) {
					return {
						before,
						after: current.text,
						status: 'renamed' as const,
						isBinary: before === null || current.text === null
					};
				}
			}
		}

		const before = baseline.hash ? await readTextBlob(baseline.hash) : '';
		const { exists, text: after } = await readDiskText(join(root, relativePath));

		const status: TurnFileStatus = !baseline.hash ? 'added' : !exists ? 'deleted' : 'modified';
		return {
			before,
			after: exists ? after : '',
			status,
			isBinary: (baseline.hash !== '' && before === null) || (exists && after === null)
		};
	})

	/**
	 * One file over the whole chat: before its first change, and as the chat
	 * left it — or as it is right now while the running turn is changing it.
	 */
	.http('snapshot:read-net-file', {
		data: t.Object({
			sessionId: t.String({ minLength: 1 }),
			path: t.String({ minLength: 1 }),
			oldPath: t.Optional(t.String({ minLength: 1 }))
		}),
		response: t.Object({
			/** Null when that side is not text, or no longer stored. */
			before: t.Union([t.String(), t.Null()]),
			after: t.Union([t.String(), t.Null()]),
			/** The running turn is changing the file. */
			running: t.Boolean()
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		const changes = standingChanges(data.sessionId);
		const session = sessionQueries.getById(data.sessionId);
		const root = resolveSessionRoot(data.sessionId)?.path;
		const pending = session && root
			? await snapshotService.getPendingChanges(root, makeScopeKey(session.project_id, session.worktree_id ?? null), data.sessionId)
			: {};
		const running = data.path in pending;
		const runs = netChangeRuns([...changes, pending]);
		const last = runs.get(data.path)?.at(-1);
		const first = runs.get(data.oldPath ?? data.path)?.[0];
		if (!first || !last) return { before: null, after: null, running };
		return {
			before: first.oldHash ? await readTextBlob(first.oldHash) : '',
			after: last.newHash ? await readTextBlob(last.newHash) : '',
			running
		};
	})

	/** Put one file (or both ends of a move) back to before this chat changed it. */
	.http('snapshot:undo-files', {
		data: t.Object({
			sessionId: t.String({ minLength: 1 }),
			paths: t.Array(t.String({ minLength: 1 }), { minItems: 1, maxItems: 2 }),
			/** The user said yes to undoing a file that is no longer as the AI left it. */
			confirmed: t.Optional(t.Boolean())
		}),
		response: t.Object({
			done: t.Boolean(),
			reason: t.Optional(t.Union([
				t.Literal('ready'),
				t.Literal('committed'),
				t.Literal('changed'),
				t.Literal('unsure'),
				t.Literal('unavailable')
			]))
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		const result = await undoSessionFiles(data.sessionId, data.paths, data.confirmed === true);
		if (result.done) announceFileUndo(data.sessionId);
		return result;
	})

	/** Take back `snapshot:undo-files`; `kept` names files changed since, which stay. */
	.http('snapshot:redo-files', {
		data: t.Object({
			sessionId: t.String({ minLength: 1 }),
			paths: t.Array(t.String({ minLength: 1 }), { minItems: 1, maxItems: 2 })
		}),
		response: t.Object({ kept: t.Array(t.String()) })
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		const result = await redoSessionFiles(data.sessionId, data.paths);
		announceFileUndo(data.sessionId);
		return result;
	})

	/**
	 * Changes made so far by a turn that is still running.
	 *
	 * Returns an empty list rather than an error whenever it cannot answer — no
	 * baseline yet, nothing dirty, a session without a project — because the
	 * caller polls this while the model streams and a failure there must not
	 * become a visible error.
	 */
	.http('snapshot:get-pending-changes', {
		data: t.Object({
			sessionId: t.String({ minLength: 1 })
		}),
		response: t.Object({
			files: t.Array(TURN_FILE_SCHEMA),
			/** Net over the active path including the running turn; null when it adds nothing. */
			net: t.Union([NET_SCHEMA, t.Null()]),
			netFiles: t.Array(NET_FILE_SCHEMA)
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);

		const session = sessionQueries.getById(data.sessionId);
		if (!session) return { files: [], net: null, netFiles: [] };

		const root = resolveSessionRoot(data.sessionId)?.path
			|| projectQueries.getById(session.project_id)?.path;
		if (!root) return { files: [], net: null, netFiles: [] };

		try {
			const changes = await snapshotService.getPendingChanges(
				root,
				makeScopeKey(session.project_id, session.worktree_id ?? null),
				data.sessionId
			);
			if (Object.keys(changes).length === 0) return { files: [], net: null, netFiles: [] };

			const files = await buildTurnFiles(changes, blobLineStats, blobFingerprints);
			return { files, ...(await netOf([...standingChanges(data.sessionId), changes])) };
		} catch (error) {
			debug.warn('snapshot', 'Failed to read pending changes:', error);
			return { files: [], net: null, netFiles: [] };
		}
	})

	// The user undid or redid single files of a chat: other devices read them again.
	.emit('snapshot:file-undone', t.Object({
		chatSessionId: t.String()
	}))

	// A turn whose file changes can't be recorded: its files could not be listed.
	.emit('snapshot:not-recorded', t.Object({
		projectId: t.String(),
		chatSessionId: t.String()
	}))

	// Ignored folders too big to keep in checkpoints, announced once per folder.
	.emit('snapshot:folders-skipped', t.Object({
		projectId: t.String(),
		folders: t.Array(t.String())
	}));

/**
 * Restore a chat session to a checkpoint — HEAD, engine resume id, checkpoint
 * tree and files, in one call.
 *
 * This used to live inline in the `snapshot:restore` WebSocket handler, which
 * made the web UI the only thing that could branch a conversation. A chat
 * channel replying to an older message, or editing one, needs exactly the
 * same operation without a connection, so the logic lives here and the
 * handler is a thin wrapper. Any change to what "restore" means is made once.
 */

import { messageQueries, sessionQueries, checkpointQueries } from '../database/queries';
import { getDatabase } from '../database';
import { snapshotService, type RestoreTarget } from './snapshot-service';
import type { FileUndoResult, RestoreChoice, RestoreOutcome, RestorePreview } from '$shared/types/restore';
import { previewOf } from './restore-plan';
import { streamManager } from '../chat/stream-manager';
import { debug } from '$shared/utils/logger';
import type { UnifiedMessage } from '$shared/types/unified';
import {
	buildCheckpointTree,
	getCheckpointPathToRoot,
	findCheckpointForHead,
	findSessionEnd,
	INITIAL_NODE_ID
} from './helpers';
import { ws } from '$backend/utils/ws';
import { resolveSessionRoot } from '../worktrees';

export interface RestoreResult extends RestoreOutcome {
	restoredTo: { messageId: string; timestamp: string };
	/** The restore can be taken back until the session's next turn begins. */
	canUndo: boolean;
}

/** Ids of a branch of the chat, first message to `endId`; empty for before the first one. */
function branchTo(endId: string | null, parents: Map<string, string | null>): string[] {
	const ids: string[] = [];
	const seen = new Set<string>();
	for (let id = endId; id && parents.has(id) && !seen.has(id); id = parents.get(id) ?? null) {
		seen.add(id);
		ids.push(id);
	}
	return ids.reverse();
}

/** The way from where the chat is to the end of `messageId`'s turn, before anything moves. */
function restoreTarget(session: ChatSessionRow, messageId: string): RestoreTarget {
	const messages = messageQueries.getAllBySessionId(session.id);
	const parents = new Map(messages.map((message) => [message.id, message.parent_message_id ?? null]));
	const wanted = messageId === INITIAL_NODE_ID ? null : messages.find((message) => message.id === messageId);
	if (wanted === undefined) throw new Error('Checkpoint message not found');
	const end = wanted ? findSessionEnd(wanted, messages) : null;

	const from = branchTo(sessionQueries.getHead(session.id), parents);
	const to = branchTo(end?.id ?? null, parents);
	let common = 0;
	while (common < from.length && common < to.length && from[common] === to[common]) common++;

	const leaving = from.slice(common);
	const clearedAt = session.file_history_cleared_at;
	const writtenAt = new Map(messages.map((message) => [message.id, message.created_at]));
	return {
		leaving,
		entering: to.slice(common),
		time: end?.created_at ?? '',
		historyCleared: !!clearedAt && [...leaving, ...to.slice(common)].some((id) => writtenAt.get(id)! < clearedAt)
	};
}

/**
 * What restoring to `messageId` does to the files: which of the AI's changes
 * go back and which stay, with the reason. `withDeleted` adds the files
 * deleted outside the chat since, which the timeline offers to bring back.
 */
export async function previewSessionRestore(sessionId: string, messageId: string, withDeleted = false): Promise<RestorePreview> {
	const session = await settledSession(sessionId);
	const target = restoreTarget(session, messageId);
	const projectPath = resolveSessionRoot(sessionId)?.path;
	if (!projectPath) return previewOf([], { historyCleared: target.historyCleared });
	return snapshotService.previewRestore(projectPath, sessionId, target, withDeleted);
}

/**
 * The message a restore to `messageId` would leave HEAD on — the end of that
 * message's turn. Lets a caller tell "continue from HEAD" (no restore at all)
 * apart from "branch from an older point" before doing anything.
 */
export function restoreTargetEnd(sessionId: string, messageId: string): string | null {
	if (messageId === INITIAL_NODE_ID) return null;
	const target = messageQueries.getById(messageId);
	if (!target || target.session_id !== sessionId) return null;
	return findSessionEnd(target, messageQueries.getAllBySessionId(sessionId)).id;
}

function broadcastRestored(sessionId: string): void {
	try {
		ws.emit.chatSession(sessionId, 'chat:messages-changed', {
			sessionId,
			reason: 'restore',
			timestamp: new Date().toISOString()
		});
	} catch (err) {
		debug.error('snapshot', 'Failed to broadcast messages-changed:', err);
	}
}

function refuseWhileGenerating(sessionId: string): ChatSessionRow {
	const session = sessionQueries.getById(sessionId);
	if (!session) throw new Error('Session not found');
	const activeStream = streamManager.getSessionStream(sessionId, session.project_id);
	if (activeStream?.status === 'active') {
		throw new Error('Cannot restore while the chat is still generating. Stop the stream first, then try again.');
	}
	return session;
}

/**
 * The session, once its last turn is fully over. Stop ends a turn at once for
 * the user, but its agent may still be writing and its changes are recorded a
 * moment later; going back before that would leave them on disk unrecorded.
 */
async function settledSession(sessionId: string): Promise<ChatSessionRow> {
	refuseWhileGenerating(sessionId);
	await snapshotService.whenSettled(sessionId);
	return refuseWhileGenerating(sessionId);
}

type ChatSessionRow = NonNullable<ReturnType<typeof sessionQueries.getById>>;

/**
 * Move the session's HEAD — and with it the engine resume id and the
 * checkpoint tree's active path — to the end of `messageId`'s turn, or to
 * before the first message with `INITIAL_NODE_ID`. Files are not touched.
 */
function moveHead(session: ChatSessionRow, messageId: string): { restoredTo: { messageId: string; timestamp: string } } {
	const sessionId = session.id;
	if (messageId === INITIAL_NODE_ID) {
		sessionQueries.clearHead(sessionId);
		sessionQueries.rederiveHeadSnapshot(sessionId);
		// Clear head_session_id so the next chat starts fresh.
		getDatabase().prepare(`UPDATE chat_sessions SET head_session_id = NULL WHERE id = ?`).run(sessionId);
		checkpointQueries.deleteForSession(sessionId);
		return { restoredTo: { messageId: INITIAL_NODE_ID, timestamp: new Date().toISOString() } };
	}

	// 1. The target message.
	const checkpointMessage = messageQueries.getById(messageId);
	if (!checkpointMessage) throw new Error('Checkpoint message not found');

	// 2-3. Every message, and the checkpoint tree built from them.
	const allMessages = messageQueries.getAllBySessionId(sessionId);
	const { checkpoints, parentMap } = buildCheckpointTree(allMessages);

	// 3b. The target may be a non-checkpoint (e.g. an assistant response, which
	// is what an edit targets): walk back to the nearest ancestor checkpoint.
	const checkpointIdSet = new Set(checkpoints.map((c) => c.id));
	const resolvedCheckpointId = checkpointIdSet.has(messageId)
		? messageId
		: findCheckpointForHead(messageId, allMessages, checkpointIdSet);

	// 4-5. HEAD moves to the end of the target's turn.
	const sessionEnd = findSessionEnd(checkpointMessage, allMessages);
	sessionQueries.updateHead(sessionId, sessionEnd.id);
	sessionQueries.rederiveHeadSnapshot(sessionId);
	debug.log('snapshot', `HEAD updated to: ${sessionEnd.id}`);

	// 5b. head_session_id, so resume works. Engine is read PER MESSAGE, not from
	// `chat_sessions.engine`: a session can switch engine mid-conversation, so
	// the session column only names the currently selected engine. Restoring
	// into a region driven by another engine must apply that region's
	// semantics, and must not adopt an SDK session id from another store.
	// Claude Code: skip cancelled fork session ids (partial messages from
	// cancelStream). Other engines: any session id on the branch is valid.
	{
		let foundSdkSessionId: string | null = null;
		const msgLookup = new Map(allMessages.map((m) => [m.id, m]));
		const engineOf = (msg: UnifiedMessage): string | null => msg.engine?.type ?? null;

		let branchEngine: string | null = null;
		{
			let probeId: string | null = sessionEnd.id;
			while (probeId) {
				const probeMsg = msgLookup.get(probeId);
				if (!probeMsg) break;
				try {
					const msg = JSON.parse(probeMsg.data) as UnifiedMessage;
					if (msg.type !== 'user') {
						const type = engineOf(msg);
						if (type) {
							branchEngine = type;
							break;
						}
					}
				} catch {
					/* skip */
				}
				probeId = probeMsg.parent_message_id || null;
			}
			if (!branchEngine) branchEngine = session.engine ?? null;
		}

		const isClaudeCode = branchEngine === 'claude-code';

		let cancelledSessionId: string | null = null;
		if (isClaudeCode) {
			try {
				const endMsg = msgLookup.get(sessionEnd.id);
				if (endMsg) {
					const endParsed = JSON.parse(endMsg.data) as UnifiedMessage;
					if (endParsed.type === 'assistant' && endParsed.stopReason === 'interrupted') {
						cancelledSessionId = endParsed.sessionId || null;
					}
				}
			} catch {
				/* skip */
			}
		}

		let walkId: string | null = sessionEnd.id;
		while (walkId) {
			const walkMsg = msgLookup.get(walkId);
			if (!walkMsg) break;
			try {
				const msg = JSON.parse(walkMsg.data) as UnifiedMessage;
				if (isClaudeCode && msg.type === 'assistant' && msg.stopReason === 'interrupted') {
					walkId = walkMsg.parent_message_id || null;
					continue;
				}
				if (isClaudeCode && cancelledSessionId && msg.sessionId === cancelledSessionId) {
					walkId = walkMsg.parent_message_id || null;
					continue;
				}
				// A message with no engine block is pre-migration: it cannot be proven
				// foreign, so keep the old behaviour and accept it.
				const msgEngine = engineOf(msg);
				if (msg.sessionId && (!branchEngine || !msgEngine || msgEngine === branchEngine)) {
					foundSdkSessionId = msg.sessionId;
					break;
				}
			} catch {
				/* skip */
			}
			walkId = walkMsg.parent_message_id || null;
		}

		if (foundSdkSessionId) sessionQueries.updateSessionId(sessionId, foundSdkSessionId);
		else sessionQueries.clearSessionId(sessionId);
	}

	// 6. checkpoint_tree_state along the restored path.
	if (resolvedCheckpointId) {
		const checkpointPath = getCheckpointPathToRoot(resolvedCheckpointId, parentMap);
		if (checkpointPath.length > 1) checkpointQueries.updateActiveChildrenAlongPath(sessionId, checkpointPath);
	}

	return { restoredTo: { messageId: sessionEnd.id, timestamp: sessionEnd.created_at } };
}

/**
 * Move a session back to `messageId` (or to before its first message, with
 * `INITIAL_NODE_ID`) and restore its files to match: of the AI's changes
 * since, those `choice` picks are undone — their defaults without one. The
 * files go first: when they can't be restored the chat stays where it is,
 * instead of moving on without them. Refuses while the session is
 * generating: restore rewrites the working tree and resets the in-memory
 * baseline, and doing that mid-stream would corrupt the end-of-turn snapshot
 * and race the engine's own writes.
 */
export async function restoreSessionTo(
	sessionId: string,
	messageId: string,
	choice?: RestoreChoice,
	kind: 'restore' | 'undo' = 'restore'
): Promise<RestoreResult> {
	const session = await settledSession(sessionId);
	debug.log('snapshot', `RESTORE - ${messageId === INITIAL_NODE_ID ? 'Restoring to initial state' : 'Moving HEAD to checkpoint'} (${messageId}) in ${sessionId}`);

	const target = restoreTarget(session, messageId);
	const previousHead = sessionQueries.getHead(sessionId);
	const startedAt = Date.now();

	let outcome: RestoreOutcome = { filesRestored: 0, broughtBack: 0, kept: 0, failed: [] };
	let canUndo = false;
	const projectPath = resolveSessionRoot(sessionId)?.path;
	if (projectPath) {
		const result = await snapshotService.restoreSessionScoped(projectPath, sessionId, target, choice);
		outcome = result.outcome;
		snapshotService.rememberUndo(sessionId, { previousHead, files: result.previous, kind, at: startedAt });
		canUndo = true;
	}
	const { restoredTo } = moveHead(session, messageId);

	broadcastRestored(sessionId);
	return { restoredTo, canUndo, ...outcome };
}

/**
 * Take the last restore back: HEAD returns to where it was and every file
 * the restore touched gets the content it had before, except those changed
 * since (`kept`). Possible until the session's next turn begins.
 */
export async function undoSessionRestore(sessionId: string): Promise<{ filesRestored: number; kept: string[] }> {
	const session = await settledSession(sessionId);
	const record = snapshotService.peekUndo(sessionId);
	if (!record) throw new Error('The chat has moved on since, so this can no longer be taken back.');

	let result: { filesRestored: number; kept: string[] } = { filesRestored: 0, kept: [] };
	const projectPath = resolveSessionRoot(sessionId)?.path;
	if (projectPath) result = await snapshotService.undoRestoreFiles(projectPath, sessionId, record);
	moveHead(session, record.previousHead ?? INITIAL_NODE_ID);

	broadcastRestored(sessionId);
	return result;
}

function sessionFolder(sessionId: string): string {
	const projectPath = resolveSessionRoot(sessionId)?.path;
	if (!projectPath) throw new Error('Project folder not found');
	return projectPath;
}

/**
 * Take files back to before this chat changed them, without undoing any
 * message. `paths` are the two ends of a move, or one file. The files and the
 * AI's record of them part here, so what was undone is kept as a step of its
 * own (`session_file_undos`).
 */
export async function undoSessionFiles(sessionId: string, paths: string[], confirmed: boolean): Promise<FileUndoResult> {
	const session = await settledSession(sessionId);
	const target = { ...restoreTarget(session, INITIAL_NODE_ID), only: new Set(paths) };
	return snapshotService.undoFiles(sessionFolder(sessionId), sessionId, target, confirmed);
}

export async function redoSessionFiles(sessionId: string, paths: string[]): Promise<{ kept: string[] }> {
	await settledSession(sessionId);
	return snapshotService.redoFiles(sessionFolder(sessionId), sessionId, new Set(paths));
}

/** How long after a restore its undo is still offered on opening the chat. */
const OFFER_UNDO_MS = 12 * 60 * 60 * 1000;

/**
 * The restore of this chat that can still be taken back, for a page that was
 * reloaded, or a server restarted, since it was announced.
 */
export function pendingSessionUndo(sessionId: string): { kind: 'restore' | 'undo'; at: number } | null {
	const record = snapshotService.peekUndo(sessionId);
	return record && Date.now() - record.at < OFFER_UNDO_MS ? { kind: record.kind, at: record.at } : null;
}

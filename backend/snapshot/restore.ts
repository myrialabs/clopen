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
import type { RestoreChoice, RestoreOutcome, RestorePreview } from '$shared/types/restore';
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

/** The checkpoint a target resolves to, and the checkpoint path for branch-aware file work. */
function resolveCheckpoint(sessionId: string, messageId: string): { checkpointId: string | null; path: string[] | undefined } {
	if (messageId === INITIAL_NODE_ID) return { checkpointId: null, path: undefined };
	const allMessages = messageQueries.getAllBySessionId(sessionId);
	const { checkpoints, parentMap } = buildCheckpointTree(allMessages);
	const checkpointIdSet = new Set(checkpoints.map((c) => c.id));
	const resolvedId = checkpointIdSet.has(messageId) ? messageId : findCheckpointForHead(messageId, allMessages, checkpointIdSet);
	return resolvedId
		? { checkpointId: resolvedId, path: getCheckpointPathToRoot(resolvedId, parentMap) }
		// No checkpoint at or before it: the restore goes to before the first one.
		: { checkpointId: null, path: undefined };
}

/** When a message's turn ended — the moment its checkpoint describes. */
function turnEndTime(sessionId: string, messageId: string | null): string {
	if (!messageId || messageId === INITIAL_NODE_ID) return '';
	const message = messageQueries.getById(messageId);
	if (!message || message.session_id !== sessionId) return '';
	return findSessionEnd(message, messageQueries.getAllBySessionId(sessionId)).created_at;
}

/** Where restoring to `messageId` goes, before anything moves. */
function restoreTarget(sessionId: string, messageId: string): RestoreTarget {
	const { checkpointId, path } = resolveCheckpoint(sessionId, messageId);
	return {
		checkpointId,
		path: path && path.length > 0 ? path : undefined,
		time: turnEndTime(sessionId, messageId),
		headTime: turnEndTime(sessionId, sessionQueries.getHead(sessionId))
	};
}

/**
 * What restoring to `messageId` would ask about: the files that changed
 * since then without this chat's AI doing it, with their defaults.
 */
export async function previewSessionRestore(sessionId: string, messageId: string): Promise<RestorePreview> {
	const projectPath = resolveSessionRoot(sessionId)?.path;
	if (!projectPath) return { items: [], counts: { deleted: { total: 0, checked: 0 }, edited: { total: 0, checked: 0 }, added: { total: 0, checked: 0 }, 'other-chat': { total: 0, checked: 0 } }, tooMany: false };
	return snapshotService.previewRestore(projectPath, sessionId, restoreTarget(sessionId, messageId));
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
 * `INITIAL_NODE_ID`) and restore its files to match: the AI's changes since
 * are undone, and of the files changed outside the chat, those `choice`
 * picks — their defaults without one. Refuses while the session is
 * generating: restore rewrites the working tree and resets the in-memory
 * baseline, and doing that mid-stream would corrupt the end-of-turn snapshot
 * and race the engine's own writes.
 */
export async function restoreSessionTo(
	sessionId: string,
	messageId: string,
	choice?: RestoreChoice
): Promise<RestoreResult> {
	const session = refuseWhileGenerating(sessionId);
	debug.log('snapshot', `RESTORE - ${messageId === INITIAL_NODE_ID ? 'Restoring to initial state' : 'Moving HEAD to checkpoint'} (${messageId}) in ${sessionId}`);

	// Read before HEAD moves: the target's time and HEAD's are both "before".
	const target = restoreTarget(sessionId, messageId);
	const previousHead = sessionQueries.getHead(sessionId);
	const { restoredTo } = moveHead(session, messageId);

	let outcome: RestoreOutcome = { filesRestored: 0, filesSkipped: 0, broughtBack: 0, removed: 0, reverted: 0 };
	let canUndo = false;
	const projectPath = resolveSessionRoot(sessionId)?.path;
	if (projectPath) {
		const result = await snapshotService.restoreSessionScoped(projectPath, sessionId, target, choice);
		outcome = result.outcome;
		snapshotService.rememberUndo(sessionId, { previousHead, files: result.previous });
		canUndo = true;
	}

	broadcastRestored(sessionId);
	return { restoredTo, canUndo, ...outcome };
}

/**
 * Take the last restore back: HEAD returns to where it was and every file
 * the restore touched gets the content it had before. Possible until the
 * session's next turn begins.
 */
export async function undoSessionRestore(sessionId: string): Promise<{ filesRestored: number }> {
	const session = refuseWhileGenerating(sessionId);
	const record = snapshotService.peekUndo(sessionId);
	if (!record) throw new Error('This restore can no longer be undone — the chat has moved on since.');

	moveHead(session, record.previousHead ?? INITIAL_NODE_ID);
	let filesRestored = 0;
	const projectPath = resolveSessionRoot(sessionId)?.path;
	if (projectPath) filesRestored = await snapshotService.undoRestoreFiles(projectPath, sessionId, record);

	broadcastRestored(sessionId);
	return { filesRestored };
}

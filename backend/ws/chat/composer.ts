/**
 * Chat Composer State
 *
 * Everything about the message box that outlives a page load, per chat session:
 *
 * - The draft: text and attachments typed in a session wait on any device.
 * - Edit mode: which message is being edited, restored with the session.
 * - The message queue holds what was sent while the AI was still working, and
 *   the server starts the next one when a turn completes — so a queued message
 *   is sent even if every tab that queued it has been closed.
 *
 * All state is in memory, like the rest of the live chat state: a restart
 * drops drafts and the queue, not conversations.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import type { StreamRequest } from '$shared/types/unified';
import { debug } from '$shared/utils/logger';
import { ws } from '$backend/utils/ws';
import { streamManager } from '../../chat/stream-manager';
import { messageQueries } from '../../database/queries';
import { INITIAL_NODE_ID } from '../../snapshot/helpers';
import { requireSessionAccess } from '../access';
import { bridgeStreamToRoom, startChatStream } from './stream';
import { registerComposer } from '../../chat-apps';
import { storedContext } from '../../chat/attachments';
import { hasBlob, isBlobId } from '../../chat/attachment-store';
import { CONTEXT_MEDIA_TYPE } from '$shared/utils/context-document';

// ============================================================================
// State
// ============================================================================

/**
 * A file in a draft: an uploaded one by its stored id (`blob`), a snapshot
 * by its bytes. Only snapshots, which the browser writes itself, travel as
 * bytes; files are uploaded over HTTP as they are attached.
 */
interface DraftAttachment {
	id: string;
	fileName: string;
	type: string;
	mediaType: string;
	size?: number;
	base64?: string;
	blob?: string;
	/** What a snapshot is — shown on its card without reading the file. */
	context?: unknown;
}

/**
 * A draft carries the revision of each part's latest write. Writes reach the
 * server in an order nobody controls — a save debounced while typing, the
 * clear that follows a send, a composer remounting mid-flight — so an older
 * write must never overwrite a newer one. An emptied draft is kept as a
 * tombstone for the same reason: a late save of the text that was just sent
 * would otherwise bring it back.
 */
interface Draft {
	text: string;
	attachments: DraftAttachment[];
	textRevision: number;
	attachmentsRevision: number;
}

interface EditState {
	messageId: string;
	messageTimestamp: string | null;
}

interface QueuedMessage {
	id: string;
	createdAt: string;
	text: string;
	attachmentCount: number;
	request: StreamRequest;
}

/** chatSessionId → its draft. */
const drafts = new Map<string, Draft>();
/**
 * chatSessionId → attachment id → its bytes. A save sends the bytes of a file
 * once, then names it by id; the draft is rebuilt from here. Kept a moment
 * past the draft that dropped them, because another tab's write that lost the
 * revision race may still be followed by one that names them.
 */
const draftBytes = new Map<string, Map<string, { base64: string; receivedAt: number }>>();
const DRAFT_BYTES_GRACE_MS = 60_000;
/** chatSessionId → the message being edited. */
const edits = new Map<string, EditState>();
/** chatSessionId → messages waiting for the current turn to finish, in order. */
const queues = new Map<string, QueuedMessage[]>();
/** Sessions whose next queued message is being started right now. */
const draining = new Set<string>();

/**
 * Chat sessions with messages still to be sent: queued behind a turn, or being
 * started right now. A restart drops the queue, so an update waits for these
 * as it waits for running turns (backend/update/run.ts) — between one turn
 * ending and the next queued one starting, no stream is active at all.
 */
export function sessionsWithQueuedMessages(): Set<string> {
	const sessions = new Set(draining);
	for (const [chatSessionId, items] of queues) {
		if (items.length > 0) sessions.add(chatSessionId);
	}
	return sessions;
}

function isSessionBusy(chatSessionId: string, projectId: string): boolean {
	if (draining.has(chatSessionId)) return true;
	return streamManager.getSessionStream(chatSessionId, projectId)?.status === 'active';
}

function isSessionStreaming(chatSessionId: string): boolean {
	return streamManager.getActiveStreams().some((stream) => stream.chatSessionId === chatSessionId);
}

/**
 * Whether a message can be edited right now: it is on the branch the session
 * is showing, and no turn is running (an edit rewinds the branch, which a
 * running turn is still writing to).
 */
function isEditable(chatSessionId: string, messageId: string): boolean {
	if (isSessionStreaming(chatSessionId)) return false;
	return messageQueries.isOnActivePath(chatSessionId, messageId);
}

function promptText(prompt: any): string {
	const content = Array.isArray(prompt?.content) ? prompt.content : [];
	return content
		.filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
		.map((block: any) => block.text as string)
		.join('\n');
}

function promptAttachmentCount(prompt: any): number {
	const content = Array.isArray(prompt?.content) ? prompt.content : [];
	return content.filter((block: any) => block?.type === 'image' || block?.type === 'document' || block?.type === 'file').length;
}

function queueView(chatSessionId: string) {
	return (queues.get(chatSessionId) ?? []).map((item) => ({
		id: item.id,
		createdAt: item.createdAt,
		text: item.text,
		attachmentCount: item.attachmentCount
	}));
}

function broadcastQueue(chatSessionId: string): void {
	ws.emit.chatSession(chatSessionId, 'chat:queue', {
		chatSessionId,
		items: queueView(chatSessionId)
	});
}

/**
 * Start a queued message as a turn of its own. It gets a fresh timestamp (it
 * was written before the turn it waited on, but belongs after it) and no
 * client-side resume id: by now the branch has moved, so the stream resolves
 * the resume target from HEAD itself.
 */
async function startQueued(item: QueuedMessage): Promise<void> {
	const { chatSessionId } = item.request;
	// Busy from now on: a message queued while this one is still starting must
	// wait behind it, not start alongside it.
	draining.add(chatSessionId);
	try {
		await startPrepared(item);
	} finally {
		draining.delete(chatSessionId);
	}
}

async function startPrepared(item: QueuedMessage): Promise<void> {
	const request: StreamRequest = {
		...item.request,
		prompt: {
			...item.request.prompt,
			createdAt: new Date().toISOString(),
			parent: { messageId: null, sessionId: null, toolUseId: null }
		}
	};
	const streamId = await startChatStream(request);
	if (!streamId) return;
	// No connection owns this stream, so the bridge lives until the turn ends.
	bridgeStreamToRoom(streamId, request.chatSessionId, request.projectId);
}

/**
 * Send a message the way the composer does: start it now if the session is
 * idle and nothing is queued ahead of it, otherwise queue it behind the turn.
 * Shared by `chat:queue-add` and anything server-side that sends on the
 * owner's behalf — a reply from a chat app arrives with no tab open at all.
 */
export async function submitPrompt(input: {
	request: StreamRequest;
}): Promise<{ outcome: 'started' | 'queued'; queueId: string }> {
	const { chatSessionId, projectId } = input.request;
	const item: QueuedMessage = {
		id: crypto.randomUUID(),
		createdAt: new Date().toISOString(),
		text: promptText(input.request.prompt),
		attachmentCount: promptAttachmentCount(input.request.prompt),
		request: input.request
	};

	if (!isSessionBusy(chatSessionId, projectId) && !queues.get(chatSessionId)?.length) {
		await startQueued(item);
		return { outcome: 'started', queueId: item.id };
	}

	const queue = queues.get(chatSessionId) ?? [];
	queue.push(item);
	queues.set(chatSessionId, queue);
	broadcastQueue(chatSessionId);
	return { outcome: 'queued', queueId: item.id };
}

/**
 * Replace the content of a message still waiting in the queue — editing it
 * before it ran. Returns false when it already started (or was dropped).
 */
export function replaceQueuedPrompt(chatSessionId: string, queueId: string, content: unknown[]): boolean {
	const item = queues.get(chatSessionId)?.find((entry) => entry.id === queueId);
	if (!item) return false;
	item.request = { ...item.request, prompt: { ...item.request.prompt, content } as StreamRequest['prompt'] };
	item.text = promptText(item.request.prompt);
	item.attachmentCount = promptAttachmentCount(item.request.prompt);
	broadcastQueue(chatSessionId);
	return true;
}

registerComposer({ submit: submitPrompt, replaceQueued: replaceQueuedPrompt });

// ============================================================================
// Lifecycle
// ============================================================================

// A completed turn starts the next queued message. Errors and cancels leave the
// queue in place: the user stopped (or the engine failed) for a reason, and
// what was queued behind it may no longer make sense — they send it on purpose.
streamManager.on('stream:lifecycle', (event: { status: string; streamId: string; projectId?: string; chatSessionId?: string }) => {
	const { status, streamId, chatSessionId } = event;
	if (status !== 'completed' || !chatSessionId) return;
	const queue = queues.get(chatSessionId);
	if (!queue?.length || draining.has(chatSessionId)) return;

	draining.add(chatSessionId);
	void (async () => {
		try {
			// Let the finished turn wind down (snapshot, cleanup) before the next one.
			await streamManager.getStream(streamId)?.streamPromise?.catch(() => {});
			const next = queues.get(chatSessionId)?.shift();
			if (!next) return;
			if (!queues.get(chatSessionId)?.length) queues.delete(chatSessionId);
			broadcastQueue(chatSessionId);
			debug.log('chat', `Starting queued message ${next.id} in session ${chatSessionId}`);
			await startQueued(next);
		} catch (error) {
			debug.error('chat', 'Failed to start queued message:', error);
		} finally {
			draining.delete(chatSessionId);
		}
	})();
});

// A new turn ends any edit in its session. The client that sent it leaves edit
// mode itself, but that notice travels fire-and-forget and is lost with a
// socket that dies under it; an edit left here would be restored on the next
// load as if it were still going — over a turn the user already sent.
streamManager.on('session:turn-started', (chatSessionId: string) => {
	edits.delete(chatSessionId);
});

/**
 * Stored attachments a message box or a queued message is holding — files
 * uploaded but not sent yet, which the attachment cleanup must leave alone.
 */
export function attachmentBlobsInUse(): Set<string> {
	const blobs = new Set<string>();
	for (const draft of drafts.values()) {
		for (const attachment of draft.attachments) if (attachment.blob) blobs.add(attachment.blob);
	}
	for (const queue of queues.values()) {
		for (const item of queue) {
			const content = (item.request.prompt as { content?: unknown })?.content;
			if (!Array.isArray(content)) continue;
			for (const block of content) {
				const blob = (block as { blob?: unknown } | null)?.blob;
				if (typeof blob === 'string') blobs.add(blob);
			}
		}
	}
	return blobs;
}

// Deleting a session drops everything its composer was holding.
streamManager.on('session:cleanup', (chatSessionId: string) => {
	drafts.delete(chatSessionId);
	draftBytes.delete(chatSessionId);
	edits.delete(chatSessionId);
	queues.delete(chatSessionId);
});

// ============================================================================
// Schemas
// ============================================================================

const attachmentSchema = t.Object({
	id: t.String(),
	fileName: t.String(),
	type: t.String(),
	mediaType: t.String(),
	size: t.Optional(t.Number()),
	base64: t.Optional(t.String()),
	blob: t.Optional(t.String()),
	context: t.Optional(t.Any())
});

/**
 * An attachment in a save: an uploaded file by its stored id; a snapshot by
 * its bytes the first time and its id alone after that.
 */
const savedAttachmentSchema = attachmentSchema;

const engineSchema = t.Object({
	type: t.Union([t.Literal('claude-code'), t.Literal('opencode'), t.Literal('copilot'), t.Literal('codex'), t.Literal('qwen'), t.Literal('pi'), t.Literal('cline'), t.Literal('cursor')]),
	provider: t.String(),
	model: t.Object({ id: t.String(), name: t.String() }),
	account: t.Object({ id: t.Number(), name: t.String() })
});

const queueItemSchema = t.Object({
	id: t.String(),
	createdAt: t.String(),
	text: t.String(),
	attachmentCount: t.Number()
});

// ============================================================================
// Router
// ============================================================================

export const composerHandler = createRouter()
	// Everything the composer restores when a session comes on screen.
	.http('chat:composer-state', {
		data: t.Object({
			chatSessionId: t.String()
		}),
		response: t.Object({
			draft: t.Object({
				text: t.String(),
				attachments: t.Array(attachmentSchema),
				textRevision: t.Number(),
				attachmentsRevision: t.Number()
			}),
			edit: t.Union([
				t.Object({ messageId: t.String(), messageTimestamp: t.Union([t.String(), t.Null()]) }),
				t.Null()
			]),
			queue: t.Array(queueItemSchema)
		})
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		const draft = drafts.get(data.chatSessionId);
		let edit = edits.get(data.chatSessionId);
		// An edit is only handed back while it can still be submitted: the branch
		// may have moved past the message (undo, another device's edit) or a turn
		// may be running, and restoring it then would show "Editing" over a
		// conversation it no longer applies to.
		if (edit && !isEditable(data.chatSessionId, edit.messageId)) {
			edits.delete(data.chatSessionId);
			edit = undefined;
		}
		return {
			draft: draft ?? { text: '', attachments: [], textRevision: 0, attachmentsRevision: 0 },
			edit: edit ? { messageId: edit.messageId, messageTimestamp: edit.messageTimestamp } : null,
			queue: queueView(data.chatSessionId)
		};
	})

	// Save the draft. Omitted fields are left as they are, so typing
	// sends text only and attachments travel only when they change — uploaded
	// files by their stored id, snapshots by their bytes only the first time. A part is only
	// replaced by a write newer than the one it holds.
	.on('chat:draft-save', {
		data: t.Object({
			chatSessionId: t.String(),
			revision: t.Number(),
			text: t.Optional(t.String()),
			attachments: t.Optional(t.Array(savedAttachmentSchema))
		})
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		const draft = drafts.get(data.chatSessionId) ?? { text: '', attachments: [], textRevision: 0, attachmentsRevision: 0 };
		if (data.text !== undefined && data.revision > draft.textRevision) {
			draft.text = data.text;
			draft.textRevision = data.revision;
		}
		if (data.attachments !== undefined) {
			const bytes = draftBytes.get(data.chatSessionId) ?? new Map<string, { base64: string; receivedAt: number }>();
			const now = Date.now();
			for (const attachment of data.attachments) {
				if (attachment.base64 !== undefined) bytes.set(attachment.id, { base64: attachment.base64, receivedAt: now });
			}
			if (data.revision > draft.attachmentsRevision) {
				const attachments: DraftAttachment[] = [];
				for (const attachment of data.attachments) {
					if (attachment.blob) {
						attachments.push(attachment);
						continue;
					}
					const base64 = attachment.base64 ?? bytes.get(attachment.id)?.base64;
					if (base64 === undefined) {
						debug.warn('chat', `Draft attachment ${attachment.id} was named before its bytes arrived; left out`);
						continue;
					}
					attachments.push({ ...attachment, base64 });
				}
				draft.attachments = attachments;
				draft.attachmentsRevision = data.revision;
				const kept = new Set(attachments.map((attachment) => attachment.id));
				for (const [id, entry] of bytes) {
					if (!kept.has(id) && now - entry.receivedAt > DRAFT_BYTES_GRACE_MS) bytes.delete(id);
				}
			}
			if (bytes.size > 0) draftBytes.set(data.chatSessionId, bytes);
			else draftBytes.delete(data.chatSessionId);
		}
		drafts.set(data.chatSessionId, draft);
	})

	// Enter (messageId) or leave (null) edit mode.
	.on('chat:edit-mode', {
		data: t.Object({
			chatSessionId: t.String(),
			messageId: t.Union([t.String(), t.Null()]),
			messageTimestamp: t.Union([t.String(), t.Null()])
		})
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);

		if (data.messageId) {
			if (!isEditable(data.chatSessionId, data.messageId)) {
				throw new Error('This message cannot be edited right now');
			}
			edits.set(data.chatSessionId, {
				messageId: data.messageId,
				messageTimestamp: data.messageTimestamp
			});
		} else {
			edits.delete(data.chatSessionId);
		}
	})

	// Where submitting an edit rewinds to: the edited message's parent. Resolved
	// here from the database, never carried by the client — a client that lost
	// it (refresh, another device) used to fall back to the very beginning of
	// the session and revert every change the chat had made.
	// Null when the message is gone (another device rewound past it): the edit
	// has nothing left to replace, which the client resolves by ending it.
	.http('chat:edit-target', {
		data: t.Object({
			chatSessionId: t.String(),
			messageId: t.String()
		}),
		response: t.Object({
			targetId: t.Union([t.String(), t.Null()])
		})
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		const message = messageQueries.getById(data.messageId);
		if (!message || message.session_id !== data.chatSessionId) {
			edits.delete(data.chatSessionId);
			return { targetId: null };
		}
		return { targetId: message.parent_message_id || INITIAL_NODE_ID };
	})

	// Send a message while the AI is working: it waits for the turn to finish.
	// If the session went idle in the meantime it simply starts now.
	.on('chat:queue-add', {
		data: t.Object({
			chatSessionId: t.String(),
			projectPath: t.String(),
			prompt: t.Any(),
			engine: engineSchema,
			profileId: t.Optional(t.Union([t.Number(), t.Null()])),
			reasoningEffort: t.Optional(t.Union([t.String(), t.Null()]))
		})
	}, async ({ data, conn }) => {
		requireSessionAccess(data.chatSessionId);
		const userId = ws.getUserId(conn);
		const projectId = ws.getProjectId(conn);

		await submitPrompt({
			request: {
				projectPath: data.projectPath,
				projectId,
				chatSessionId: data.chatSessionId,
				prompt: data.prompt,
				engine: data.engine,
				profileId: data.profileId,
				reasoningEffort: data.reasoningEffort,
				requestedByUserId: userId
			}
		});
	})

	// Drop a queued message.
	.on('chat:queue-remove', {
		data: t.Object({
			chatSessionId: t.String(),
			id: t.String()
		})
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		const queue = queues.get(data.chatSessionId);
		const index = queue?.findIndex((item) => item.id === data.id) ?? -1;
		if (!queue || index === -1) return;
		queue.splice(index, 1);
		if (queue.length === 0) queues.delete(data.chatSessionId);
		broadcastQueue(data.chatSessionId);
	})

	// Take a queued message back into the composer to change it. Returns its
	// content so nothing has to be retyped.
	.http('chat:queue-take', {
		data: t.Object({
			chatSessionId: t.String(),
			id: t.String()
		}),
		response: t.Union([
			t.Object({
				text: t.String(),
				attachments: t.Array(t.Object({
					type: t.String(),
					mediaType: t.String(),
					fileName: t.String(),
					data: t.Optional(t.String()),
					blob: t.Optional(t.String()),
					size: t.Optional(t.Number()),
					context: t.Optional(t.Any())
				}))
			}),
			t.Null()
		])
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		const queue = queues.get(data.chatSessionId);
		const index = queue?.findIndex((item) => item.id === data.id) ?? -1;
		if (!queue || index === -1) return null;
		const [item] = queue.splice(index, 1);
		if (queue.length === 0) queues.delete(data.chatSessionId);
		broadcastQueue(data.chatSessionId);

		const content = Array.isArray((item.request.prompt as any)?.content) ? (item.request.prompt as any).content : [];
		// Uploaded files come back by their stored id; snapshots by their bytes.
		const attachments = content
			.filter((block: any) =>
				((block?.type === 'image' || block?.type === 'document') && typeof block.data === 'string')
				|| (block?.type === 'file' && typeof block.blob === 'string'))
			.map((block: any, i: number) => ({
				type: block.type === 'image' ? 'image' : (block.mediaType === 'application/pdf' ? 'pdf' : 'document'),
				mediaType: block.mediaType || 'application/octet-stream',
				fileName: block.title || `attachment-${i + 1}`,
				...(typeof block.data === 'string' && { data: block.data as string }),
				...(typeof block.blob === 'string' && { blob: block.blob as string }),
				...(typeof block.size === 'number' && { size: block.size as number }),
				// A snapshot taken back shows on its card as what it is, as it did before.
				...(typeof block.blob === 'string' && block.mediaType === CONTEXT_MEDIA_TYPE && isBlobId(block.blob) && hasBlob(block.blob) && {
					context: storedContext(block.blob) ?? undefined
				})
			}));
		return { text: item.text, attachments };
	})

	// Send a queued message now. While a turn runs that means "next"; when the
	// session is idle (the queue was paused by a cancel or an error) it starts.
	.on('chat:queue-send-now', {
		data: t.Object({
			chatSessionId: t.String(),
			id: t.String()
		})
	}, async ({ data, conn }) => {
		requireSessionAccess(data.chatSessionId);
		const projectId = ws.getProjectId(conn);
		const queue = queues.get(data.chatSessionId);
		const index = queue?.findIndex((item) => item.id === data.id) ?? -1;
		if (!queue || index === -1) return;

		const [item] = queue.splice(index, 1);
		if (isSessionBusy(data.chatSessionId, projectId)) {
			queue.unshift(item);
			broadcastQueue(data.chatSessionId);
			return;
		}
		if (queue.length === 0) queues.delete(data.chatSessionId);
		broadcastQueue(data.chatSessionId);
		await startQueued(item);
	})

	.emit('chat:queue', t.Object({
		chatSessionId: t.String(),
		items: t.Array(queueItemSchema)
	}));

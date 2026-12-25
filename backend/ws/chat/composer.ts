/**
 * Chat Composer State
 *
 * Everything about the message box that outlives a page load, per chat session:
 *
 * - The draft: text and attachments typed in a session wait on any device.
 * - Edit mode: which message is being edited, restored with the session.
 * - The message queue holds what was sent while the AI was still working. At
 *   the turn's next step boundary the server hands it to the running turn,
 *   which the engine reads at its next step (see handOver); the engine taking
 *   it in is what moves it from the queue into the conversation. What cannot
 *   join the turn (sent for another engine or model) starts when the turn is
 *   over. Either way it is sent even if every tab that queued it has closed.
 *
 * All state is in memory, like the rest of the live chat state: a restart
 * drops drafts and the queue, not conversations.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import type { StreamRequest } from '$shared/types/unified';
import { debug } from '$shared/utils/logger';
import { ws } from '$backend/utils/ws';
import { streamManager, joinsTurn, type PreparedSteer, type StreamState, type TurnSettings } from '../../chat/stream-manager';
import { messageQueries, savedChatDraftQueries } from '../../database/queries';
import { INITIAL_NODE_ID } from '../../snapshot/helpers';
import { requireSessionAccess } from '../access';
import { bridgeStreamToRoom, startChatStream } from './stream';
import { registerComposer } from '../../chat-apps';
import { normalizeAttachments, storedContext } from '../../chat/attachments';
import { blobSize, hasBlob, isBlobId, putBlob } from '../../chat/attachment-store';
import { MAX_INLINE_ATTACHMENT_BYTES } from '$shared/constants/attachments';
import type { SavedChatDraft, SavedChatDraftAttachment, SavedChatDraftAttachmentInput } from '$shared/types/chat-composer';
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

/**
 * Where a queued message is: waiting for the turn's next step boundary (or
 * for the turn to end), or handed to the running turn and not yet taken in by
 * its engine — no longer the user's to change.
 */
type QueuedState = 'waiting' | 'delivering';

interface QueuedMessage {
	id: string;
	createdAt: string;
	text: string;
	attachmentCount: number;
	request: StreamRequest;
	state: QueuedState;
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
/** Sessions whose queued messages are being handed to the running turn right now. */
const handingOver = new Set<string>();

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

/** What a queued snapshot is, with the choice its message made about it. */
function queuedContext(block: { blob: string; referenceOnly?: unknown }) {
	const context = storedContext(block.blob);
	return context ? { ...context, ...(block.referenceOnly === true && { referenceOnly: true }) } : undefined;
}

/**
 * A queued message's files: uploaded ones by their stored id, snapshots by
 * their bytes — what taking it back, or copying it, needs to bring them along.
 */
function queuedAttachments(item: QueuedMessage) {
	const content = Array.isArray((item.request.prompt as any)?.content) ? (item.request.prompt as any).content : [];
	return content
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
				context: queuedContext(block)
			})
		})) as Array<{ type: string; mediaType: string; fileName: string; data?: string; blob?: string; size?: number; context?: unknown }>;
}

/** Bytes a queue update carries inline at most per file; bigger ones go by stored id only. */
const QUEUE_VIEW_INLINE_BYTES = 64 * 1024;

function queueView(chatSessionId: string) {
	return (queues.get(chatSessionId) ?? []).map((item) => ({
		id: item.id,
		createdAt: item.createdAt,
		text: item.text,
		attachmentCount: item.attachmentCount,
		// For copying a queued message with its files, on the spot.
		// A big one kept inline goes by name only; every file keeps its place, so `@N` still matches.
		attachments: queuedAttachments(item).map((attachment) => {
			const { data, ...rest } = attachment;
			return !attachment.blob && data !== undefined && data.length <= QUEUE_VIEW_INLINE_BYTES * 4 / 3 ? { ...rest, data } : rest;
		}),
		state: item.state
	}));
}

/** A waiting message the user may still change or drop; a delivering one is the engine's. */
function findWaiting(chatSessionId: string, id: string): { queue: QueuedMessage[]; index: number } | null {
	const queue = queues.get(chatSessionId);
	const index = queue?.findIndex((item) => item.id === id && item.state === 'waiting') ?? -1;
	return queue && index !== -1 ? { queue, index } : null;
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
		request: input.request,
		state: 'waiting'
	};

	if (!isSessionBusy(chatSessionId, projectId) && !queues.get(chatSessionId)?.length) {
		await startQueued(item);
		return { outcome: 'started', queueId: item.id };
	}

	const queue = queues.get(chatSessionId) ?? [];
	queue.push(item);
	queues.set(chatSessionId, queue);
	broadcastQueue(chatSessionId);

	// A turn waiting only on background work sits at a step boundary already:
	// there is no next one to wait for.
	// Otherwise it is prepared now, to be handed over at the next one.
	const stream = streamManager.getSessionStream(chatSessionId, projectId);
	if (stream?.status === 'active') {
		if (streamManager.isAtStepBoundary(stream.streamId)) void handOver(stream);
		else prepareAhead(stream);
	}
	return { outcome: 'queued', queueId: item.id };
}

function settingsOf(request: StreamRequest): TurnSettings {
	return {
		engine: request.engine.type,
		modelId: request.engine.model.id,
		accountId: request.engine.account?.id,
		reasoningEffort: request.reasoningEffort,
		profileId: request.profileId
	};
}

function settingsOfStream(stream: StreamState): TurnSettings {
	return {
		engine: stream.engine,
		modelId: stream.modelId,
		accountId: stream.accountId,
		reasoningEffort: stream.reasoningEffort,
		profileId: stream.profileId
	};
}

/**
 * At a step boundary of a session's running turn, hand it what the user sent
 * meanwhile — every engine reads it at its next step (see AIEngine.steer).
 *
 * The waiting messages at the head of the queue that the turn can take — same
 * engine, model, account, reasoning level and Profile — go together, as one
 * delivery; the next delivery waits until the engine has taken this one in,
 * so the conversation keeps the order they were sent in. When the first
 * waiting message asks for other settings, the turn is ended here instead,
 * and that message starts the next turn as the queue drains.
 */
async function handOver(stream: StreamState): Promise<void> {
	const { chatSessionId, streamId } = stream;
	if (handingOver.has(chatSessionId) || draining.has(chatSessionId)) return;
	const queue = queues.get(chatSessionId);
	if (!queue?.length || queue.some((item) => item.state === 'delivering')) return;

	const batch = joinableBatch(stream, queue);
	if (batch.length === 0) {
		await streamManager.endTurnForNext(streamId);
		return;
	}

	handingOver.add(chatSessionId);
	for (const item of batch) item.state = 'delivering';
	broadcastQueue(chatSessionId);
	let taken = false;
	try {
		const ready = await preparedFor(stream, batch);
		taken = ready ? await streamManager.steer(ready) : false;
	} catch (error) {
		debug.error('chat', `Handing queued messages to the running turn of ${chatSessionId} failed:`, error);
	} finally {
		handingOver.delete(chatSessionId);
	}
	// Not taken: the turn is ending, and the queue starts them when it has.
	if (!taken) settleDelivering(chatSessionId);
}

/** The waiting messages at the head of the queue that the running turn can take. */
function joinableBatch(stream: StreamState, queue: QueuedMessage[]): QueuedMessage[] {
	const running = settingsOfStream(stream);
	const batch: QueuedMessage[] = [];
	for (const item of queue) {
		if (!joinsTurn(running, settingsOf(item.request))) break;
		batch.push(item);
	}
	return batch;
}

/**
 * chatSessionId → the waiting messages at the head of its queue, prepared for
 * its running turn (see StreamManager.prepareSteer). Keyed by the stream and
 * the messages, so a changed queue or a new turn prepares again.
 */
const prepared = new Map<string, { key: string; ready: Promise<PreparedSteer | null> }>();

const batchKey = (streamId: string, batch: QueuedMessage[]) => `${streamId}:${batch.map((item) => item.id).join(',')}`;

function startPreparing(stream: StreamState, batch: QueuedMessage[]): Promise<PreparedSteer | null> {
	const ready = (async () => {
		// One attachment rule for every message, as a turn's first one gets it.
		const items = await Promise.all(batch.map(async (item) => ({
			queueId: item.id,
			request: await normalizeAttachments(item.request, stream.projectPath ?? item.request.projectPath)
		})));
		return streamManager.prepareSteer(stream.streamId, items);
	})().catch((error) => {
		debug.error('chat', `Preparing queued messages of ${stream.chatSessionId} failed:`, error);
		return null;
	});
	prepared.set(stream.chatSessionId, { key: batchKey(stream.streamId, batch), ready });
	return ready;
}

/** The prepared delivery for `batch`, made now if it was not made ahead. */
function preparedFor(stream: StreamState, batch: QueuedMessage[]): Promise<PreparedSteer | null> {
	const entry = prepared.get(stream.chatSessionId);
	prepared.delete(stream.chatSessionId);
	if (entry && entry.key === batchKey(stream.streamId, batch)) return entry.ready;
	return startPreparing(stream, batch);
}

/**
 * Prepare what waits while the turn is still busy, so the step boundary only
 * has to hand it over. Not before the run has resolved its Profile, which
 * decides what a `/skill` expands to.
 */
function prepareAhead(stream: StreamState): void {
	const queue = queues.get(stream.chatSessionId);
	if (!queue?.length || stream.status !== 'active' || stream.activeProfileId === undefined) return;
	if (queue.some((item) => item.state === 'delivering')) return;
	const batch = joinableBatch(stream, queue);
	if (batch.length === 0) return;
	if (prepared.get(stream.chatSessionId)?.key === batchKey(stream.streamId, batch)) return;
	void startPreparing(stream, batch);
}

/** A queued message changed or left: what was prepared for it no longer applies. */
function forgetPrepared(chatSessionId: string): void {
	prepared.delete(chatSessionId);
}

/** Messages handed over and not taken in go back to waiting. */
function settleDelivering(chatSessionId: string): void {
	const queue = queues.get(chatSessionId);
	if (!queue?.some((item) => item.state === 'delivering')) return;
	for (const item of queue) item.state = 'waiting';
	broadcastQueue(chatSessionId);
}

/**
 * Replace the content of a message still waiting in the queue — editing it
 * before it ran. Returns false when it already started (or was dropped).
 */
export function replaceQueuedPrompt(chatSessionId: string, queueId: string, content: unknown[]): boolean {
	const found = findWaiting(chatSessionId, queueId);
	if (!found) return false;
	const item = found.queue[found.index];
	forgetPrepared(chatSessionId);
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

// Every step boundary of a running turn is a chance to hand it what waits.
streamManager.onStepBoundary(handOver);

// The engine took messages in: they are in the conversation now.
// What still waits is prepared for the next boundary.
streamManager.on('stream:prompt-accepted', (event: { streamId: string; chatSessionId: string; queueIds: string[] }) => {
	const queue = queues.get(event.chatSessionId);
	if (!queue) return;
	const accepted = new Set(event.queueIds);
	const left = queue.filter((item) => !accepted.has(item.id));
	if (left.length === 0) queues.delete(event.chatSessionId);
	else queues.set(event.chatSessionId, left);
	broadcastQueue(event.chatSessionId);
	const stream = streamManager.getStream(event.streamId);
	if (stream) prepareAhead(stream);
});

// A turn that ended without taking in what was handed to it leaves it waiting.
// A completed turn then starts the next queued message. Errors and cancels
// leave the queue in place: the user stopped (or the engine failed) for a
// reason, and what was queued behind it may no longer make sense — they send
// it on purpose.
streamManager.on('stream:lifecycle', (event: { status: string; streamId: string; projectId?: string; chatSessionId?: string }) => {
	const { status, streamId, chatSessionId } = event;
	if (chatSessionId) {
		forgetPrepared(chatSessionId);
		settleDelivering(chatSessionId);
	}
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
	for (const blob of savedChatDraftQueries.attachmentBlobsInUse()) blobs.add(blob);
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

/**
 * Chats whose message box holds something not sent yet — typed text, an
 * attachment, a queued message. An empty chat with a draft is not empty to the
 * person writing in it, so the empty-chat cleanup leaves these alone.
 */
export function sessionsWithPendingInput(): Set<string> {
	const ids = new Set(savedChatDraftQueries.sessionIdsWithDrafts());
	for (const [sessionId, draft] of drafts) {
		if (draft.text.trim() || draft.attachments.length > 0) ids.add(sessionId);
	}
	for (const [sessionId, queue] of queues) if (queue.length > 0) ids.add(sessionId);
	return ids;
}

// Deleting a session drops everything its composer was holding.
streamManager.on('session:cleanup', (chatSessionId: string) => {
	forgetPrepared(chatSessionId);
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

const savedDraftAttachmentInputSchema = t.Object({
	id: t.String({ minLength: 1, maxLength: 128 }),
	fileName: t.String({ minLength: 1, maxLength: 1024 }),
	mediaType: t.String({ minLength: 1, maxLength: 255 }),
	size: t.Optional(t.Number({ minimum: 0 })),
	blob: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
	base64: t.Optional(t.String({ maxLength: Math.ceil(MAX_INLINE_ATTACHMENT_BYTES * 4 / 3) + 4 })),
	context: t.Optional(t.Any())
});

const savedDraftAttachmentOutputSchema = t.Object({
	id: t.String(),
	fileName: t.String(),
	mediaType: t.String(),
	size: t.Number(),
	blob: t.String(),
	context: t.Optional(t.Any())
});

const savedChatDraftSchema = t.Object({
	id: t.String(),
	sessionId: t.String(),
	title: t.String(),
	text: t.String(),
	attachments: t.Array(savedDraftAttachmentOutputSchema),
	position: t.Number(),
	createdAt: t.String(),
	updatedAt: t.String()
});

function persistSavedDraftAttachments(input: SavedChatDraftAttachmentInput[]): SavedChatDraftAttachment[] {
	return input.map((attachment) => {
		if (attachment.blob) {
			if (!isBlobId(attachment.blob) || !hasBlob(attachment.blob)) {
				throw new Error(`Attachment "${attachment.fileName}" is no longer stored. Attach it again before saving this draft.`);
			}
			return {
				id: attachment.id,
				fileName: attachment.fileName,
				mediaType: attachment.mediaType,
				size: blobSize(attachment.blob),
				blob: attachment.blob,
				...(attachment.context && { context: attachment.context })
			};
		}
		if (attachment.base64 === undefined) throw new Error(`Attachment "${attachment.fileName}" is not ready to save.`);
		const bytes = Buffer.from(attachment.base64, 'base64');
		if (bytes.byteLength > MAX_INLINE_ATTACHMENT_BYTES) throw new Error(`Attachment "${attachment.fileName}" is too large to save in a draft.`);
		if (attachment.size !== undefined && attachment.size !== bytes.byteLength) throw new Error(`Attachment "${attachment.fileName}" has an invalid size.`);
		const stored = putBlob(bytes);
		return {
			id: attachment.id,
			fileName: attachment.fileName,
			mediaType: attachment.mediaType,
			size: stored.size,
			blob: stored.blob,
			...(attachment.context && { context: attachment.context })
		};
	});
}

const engineSchema = t.Object({
	type: t.Union([t.Literal('claude-code'), t.Literal('opencode'), t.Literal('copilot'), t.Literal('codex'), t.Literal('qwen'), t.Literal('pi'), t.Literal('cline'), t.Literal('grok-build')]),
	provider: t.String(),
	model: t.Object({ id: t.String(), name: t.String() }),
	account: t.Object({ id: t.Number(), name: t.String() })
});

const queueItemSchema = t.Object({
	id: t.String(),
	createdAt: t.String(),
	text: t.String(),
	attachmentCount: t.Number(),
	attachments: t.Array(t.Object({
		type: t.String(),
		mediaType: t.String(),
		fileName: t.String(),
		data: t.Optional(t.String()),
		blob: t.Optional(t.String()),
		size: t.Optional(t.Number()),
		context: t.Optional(t.Any())
	})),
	state: t.Union([t.Literal('waiting'), t.Literal('delivering')])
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
	.http('chat:saved-drafts-list', {
		data: t.Object({ chatSessionId: t.String() }),
		response: t.Array(savedChatDraftSchema)
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		return savedChatDraftQueries.list(data.chatSessionId);
	})
	.http('chat:saved-draft-save', {
		data: t.Object({
			chatSessionId: t.String(),
			id: t.Optional(t.String()),
			title: t.String({ minLength: 1, maxLength: 120 }),
			text: t.String(),
			attachments: t.Array(savedDraftAttachmentInputSchema, { maxItems: 100 })
		}),
		response: savedChatDraftSchema
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		const attachments = persistSavedDraftAttachments(data.attachments);
		if (!data.text.trim() && attachments.length === 0) throw new Error('Write a message or attach a file before saving a draft.');
		const input = {
			sessionId: data.chatSessionId,
			title: data.title.trim(),
			text: data.text,
			attachments
		};
		if (!data.id) return savedChatDraftQueries.create(input);
		const updated = savedChatDraftQueries.update({ ...input, id: data.id });
		if (!updated) throw new Error('Saved draft not found in this chat.');
		return updated;
	})
	.http('chat:saved-draft-delete', {
		data: t.Object({ chatSessionId: t.String(), id: t.String() }),
		response: t.Object({ deleted: t.Boolean() })
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		return { deleted: savedChatDraftQueries.remove(data.id, data.chatSessionId) };
	})
	.http('chat:saved-draft-move', {
		data: t.Object({ chatSessionId: t.String(), id: t.String(), direction: t.Union([t.Literal('up'), t.Literal('down')]) }),
		response: t.Array(savedChatDraftSchema)
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		savedChatDraftQueries.move(data.id, data.chatSessionId, data.direction);
		return savedChatDraftQueries.list(data.chatSessionId);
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

	// Send a message while the AI is working: it joins the running turn at its
	// next step (see handOver). If the session went idle in the meantime it
	// simply starts now.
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
		const found = findWaiting(data.chatSessionId, data.id);
		if (!found) return;
		forgetPrepared(data.chatSessionId);
		const { queue, index } = found;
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
		const found = findWaiting(data.chatSessionId, data.id);
		if (!found) return null;
		forgetPrepared(data.chatSessionId);
		const { queue, index } = found;
		const [item] = queue.splice(index, 1);
		if (queue.length === 0) queues.delete(data.chatSessionId);
		broadcastQueue(data.chatSessionId);

		const attachments = queuedAttachments(item);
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
		const found = findWaiting(data.chatSessionId, data.id);
		if (!found) return;
		forgetPrepared(data.chatSessionId);
		const { queue, index } = found;

		const [item] = queue.splice(index, 1);
		if (isSessionBusy(data.chatSessionId, projectId)) {
			// First among the waiting: what was already handed over stays ahead.
			const firstWaiting = queue.findIndex((entry) => entry.state === 'waiting');
			queue.splice(firstWaiting === -1 ? queue.length : firstWaiting, 0, item);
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

/**
 * Chat Streaming Events (Optimized)
 *
 * High-performance event-driven chat streaming with:
 * - Zero polling (pure EventEmitter push)
 * - Automatic cleanup on disconnect
 * - Support for stream cancellation
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { streamManager, type StreamEvent } from '../../chat/stream-manager';
import type { EngineType, StreamRequest, UnifiedMessage } from '$shared/types/unified';
import { debug } from '$shared/utils/logger';
import { trimSubAgentForWire } from '$shared/utils/subagent-wire-trim';
import { ws } from '$backend/utils/ws';
import { broadcastPresence } from '../projects/status';
import { projectQueries, sessionQueries, messageQueries } from '../../database/queries';
import { sendPushToUser } from '../../push/sender';
import { chatStreamPushTag, waitingInputPushTag } from '../../push/tags';
import {
	chatNotificationMessage,
	type ChatNotificationContext
} from '$shared/constants/notification-messages';
import { requireSessionAccess } from '../access';
import { resolveSessionPath } from '../../worktrees';
import { normalizeAttachments } from '../../chat/attachments';

/**
 * Where a notification-worthy event happened, resolved once on the server.
 *
 * The browser cannot do this itself: the sessions store only holds the project
 * currently open, and these notifications exist precisely for the chats the
 * user is *not* looking at. Shipping the resolved names in the event payload
 * also keeps the tab's local toast worded identically to the server push that
 * replaces it — they share a tag, so any difference would read as the
 * notification rewriting itself.
 *
 * Missing rows yield `undefined`, never a placeholder: the composer drops an
 * absent segment, which says more than the word "Unknown" did.
 */
function resolveNotificationContext(
	projectId: string,
	chatSessionId: string | undefined
): ChatNotificationContext {
	return {
		projectName: projectQueries.getById(projectId)?.name || undefined,
		sessionTitle: chatSessionId ? sessionQueries.getById(chatSessionId)?.title || undefined : undefined
	};
}

/**
 * Where tapping a notification lands: the session it is about, through the
 * `#session/<project>/<session>` route, instead of whatever was open last.
 */
function sessionLinkPath(projectId: string, chatSessionId: string): string {
	return `/#session/${encodeURIComponent(projectId)}/${encodeURIComponent(chatSessionId)}`;
}

/**
 * Broadcast presence + notify every device when a chat message may flip the
 * stream's waiting-for-input state (an AskUserQuestion tool_use arrives, or a
 * tool_result answers it). `event.data.message` IS the UnifiedMessage, so its
 * blocks live at `.content` — reading `.message.content` (one level too deep)
 * silently yields `[]` and the status indicators never update until refresh.
 *
 * Driven by the stream manager's global `stream:message`, NOT by the per-room
 * bridge. A bridge lives only as long as the connection that opened it, so a
 * question arriving after the user closed the tab used to reach nobody — no
 * presence, no push — which is exactly when a notification matters. It also
 * fired once per attached tab; the global event fires once per message.
 */
function handleWaitingInputChange(
	event: StreamEvent,
	chatSessionId: string,
	projectId: string | undefined,
): void {
	const message = event.data?.message;
	const msgContent = Array.isArray(message?.content) ? message.content : [];
	if (!projectId) return;

	const askToolUse = msgContent.find(
		(item: any) => item.type === 'tool_use' && item.name === 'AskUserQuestion'
	);
	const hasToolResult = msgContent.some((item: any) => item.type === 'tool_result');

	// Recompute presence whenever the waiting state may have changed in either
	// direction (AskUserQuestion → amber, tool_result → green).
	if (askToolUse || hasToolResult) {
		broadcastPresence().catch((err) => {
			debug.warn('chat', 'Presence broadcast error on waiting-input state change:', err);
		});
	}

	// Notify every device when AskUserQuestion arrives (sound + push)
	if (askToolUse) {
		const context = resolveNotificationContext(projectId, chatSessionId);

		ws.emit.signedIn('chat:waiting-input', {
			projectId,
			chatSessionId,
			toolUseId: askToolUse.id,
			timestamp: event.data?.timestamp || new Date().toISOString(),
			...context
		});

		// Background route: reach the requester's devices even when Chrome is
		// closed. Deterministic tag replaces (not stacks with) the local toast
		// the open tab shows for the same question.
		const requestedByUserId = streamManager.getSessionStream(
			chatSessionId,
			projectId
		)?.requestedByUserId;
		if (requestedByUserId) {
			void sendPushToUser(requestedByUserId, {
				...chatNotificationMessage('waiting-input', context),
				tag: waitingInputPushTag(askToolUse.id),
				url: sessionLinkPath(projectId, chatSessionId)
			}).catch((error) => {
				debug.warn('notification', 'Background waiting-input push failed:', error);
			});
		}
	}
}

// A stream started or stopped waiting on background work between turns: every
// device's indicator follows presence (see waitingOnBackground).
streamManager.on('stream:background', () => {
	broadcastPresence().catch((err) => {
		debug.warn('chat', 'Presence broadcast error on background-work change:', err);
	});
});

// A turn started or stopped retrying / going silent: the chat indicator on every
// device follows presence (see StreamState.engineStatus).
streamManager.on('stream:engine-status', () => {
	broadcastPresence().catch((err) => {
		debug.warn('chat', 'Presence broadcast error on engine-status change:', err);
	});
});

streamManager.on('stream:message', (payload: { event: StreamEvent; chatSessionId: string; projectId?: string }) => {
	try {
		handleWaitingInputChange(payload.event, payload.chatSessionId, payload.projectId);
	} catch (err) {
		debug.error('chat', 'Waiting-input handling failed:', err);
	}
});

// ============================================================================
// Global stream lifecycle handler (module-level, not per-connection)
//
// This fires for ALL stream completions, even when no per-connection subscriber
// exists (e.g., after browser refresh when user is on a different project).
// Ensures cross-project notifications (presence update, sound, push) always work.
// ============================================================================
streamManager.on('stream:lifecycle', (event: { status: string; streamId: string; projectId?: string; chatSessionId?: string; requestedByUserId?: string; timestamp: string; reason?: string }) => {
	const { status, streamId, projectId, chatSessionId, requestedByUserId, timestamp, reason } = event;
	if (!projectId) return;

	debug.log('chat', `Stream lifecycle: ${status} for project ${projectId} session ${chatSessionId}${reason ? ` (reason: ${reason})` : ''}`);

	// Mark any tool_use blocks that never got a tool_result as interrupted (persisted to DB)
	if (chatSessionId) {
		try {
			messageQueries.markInterruptedMessages(chatSessionId);
		} catch (err) {
			debug.error('chat', 'Failed to mark interrupted messages:', err);
		}
	}

	// Resolved once and shared: the payload below carries it to the open tab,
	// and the background push below that reuses the very same values, so the
	// two copies of one event cannot word themselves differently.
	const context = resolveNotificationContext(projectId, chatSessionId);

	// Notify every device (cross-project notification for sound + push)
	ws.emit.signedIn('chat:stream-finished', {
		projectId,
		chatSessionId: chatSessionId || '',
		streamId,
		status: status as 'completed' | 'error' | 'cancelled',
		timestamp,
		reason,
		...context
	});

	// Background route: the open tab notifies locally via the WS event above;
	// this reaches the requester's devices when Chrome is closed. The shared
	// deterministic tag means an open tab's local toast is replaced, never
	// duplicated. Never throws — chat completion must not depend on push.
	if (requestedByUserId && reason !== 'session-deleted') {
		// `cancelled` gets its own title. Filing it under a "complete" heading
		// with an "interrupted" body made the notification contradict itself.
		const notificationEvent =
			status === 'error' ? 'error' : status === 'cancelled' ? 'cancelled' : 'completed';
		void sendPushToUser(requestedByUserId, {
			...chatNotificationMessage(notificationEvent, context),
			tag: chatStreamPushTag(streamId),
			...(chatSessionId ? { url: sessionLinkPath(projectId, chatSessionId) } : {})
		}).catch((error) => {
			debug.warn('notification', 'Background stream-finished push failed:', error);
		});
	}

	// Broadcast updated presence (status indicators for all projects)
	broadcastPresence().catch((err) => {
		debug.warn('chat', 'Presence broadcast error after stream lifecycle:', err);
	});
});

// Notify every device when a snapshot is captured (so the timeline modal can refresh stats)
streamManager.on('snapshot:captured', (event: { projectId: string; chatSessionId: string }) => {
	const { projectId, chatSessionId } = event;
	if (!projectId) return;

	ws.emit.signedIn('snapshot:captured', { projectId, chatSessionId });
});

// In-memory store for model state per chat session (keyed by chatSessionId)
const chatSessionModelState = new Map<string, { engine: string; provider: string; modelId: string; modelName: string; reasoningEffort?: string | null; senderId: string }>();

// In-memory store for account state per chat session (keyed by chatSessionId)
const chatSessionAccountState = new Map<string, { accountId: number | null; senderId: string }>();

/** Streams currently forwarded to their room — at most one bridge each. */
const roomBridges = new Map<string, () => void>();

/**
 * Forward one stream's events to its chat session room until the stream ends.
 *
 * Every path that attaches a stream to the room goes through here — the
 * sender's own request, a client re-attaching after a refresh, and a queued
 * message the server starts on its own — so the event wire format exists once.
 *
 * Idempotent per stream, and not tied to any connection. A bridge emits to the
 * whole room, so one is all a room ever needs: every client that re-attached
 * used to add its own, and each frame then reached every device once per
 * bridge (the client dropped the copies by `seq`, the bandwidth was spent).
 * Tying a bridge to its connection had the opposite failure: when the sender's
 * tab closed, its bridge went with it and the other devices still in the room
 * stopped receiving the turn. It lives until the stream's terminal event.
 */
export function bridgeStreamToRoom(
	streamId: string,
	chatSessionId: string,
	projectId: string | undefined,
	options: { presenceOnConnection?: boolean } = {}
): void {
	if (roomBridges.has(streamId)) return;
	const { presenceOnConnection = true } = options;

	const handleStreamEvent = (event: StreamEvent) => {
		try {
			switch (event.type) {
				case 'connection':
					ws.emit.chatSession(chatSessionId, 'chat:connection', {
						chatSessionId,
						processId: event.data.processId,
						timestamp: event.data.timestamp,
						seq: event.seq
					});
					if (presenceOnConnection) {
						broadcastPresence().catch((err) => {
							debug.warn('chat', 'Presence broadcast error on stream connection event:', err);
						});
					}
					break;

				case 'message': {
					ws.emit.chatSession(chatSessionId, 'chat:message', {
						chatSessionId,
						processId: event.processId,
						message: trimSubAgentForWire(event.data.message),
						usage: event.data.usage,
						timestamp: event.data.timestamp,
						message_id: event.data.message_id,
						parent_message_id: event.data.parent_message_id,
						engine: event.data.engine,
						seq: event.seq
					});
					// Waiting-input presence and notifications are handled once per
					// message by the global `stream:message` listener above.
					break;
				}

				case 'partial':
					ws.emit.chatSession(chatSessionId, 'chat:partial', {
						chatSessionId,
						processId: event.processId,
						eventType: event.data.eventType as any,
						block: event.data.block ?? 0,
						...(typeof event.data.offset === 'number' && { offset: event.data.offset }),
						...(typeof event.data.partialText === 'string' && { partialText: event.data.partialText }),
						deltaText: event.data.deltaText || '',
						...(event.data.reasoning && { reasoning: true }),
						timestamp: event.data.timestamp,
						seq: event.seq
					});
					break;

				case 'notification':
					ws.emit.chatSession(chatSessionId, 'chat:notification', {
						notification: event.data.notification,
						timestamp: event.data.timestamp,
						seq: event.seq
					});
					break;

				case 'rate_limit':
					ws.emit.chatSession(chatSessionId, 'chat:rate_limit', {
						chatSessionId: event.data.chatSessionId,
						engine: event.data.engine,
						accountId: event.data.accountId,
						status: event.data.status,
						utilization: event.data.utilization,
						resetsAt: event.data.resetsAt,
						rateLimitType: event.data.rateLimitType ?? null,
						timestamp: event.data.timestamp,
						seq: event.seq
					});
					break;

				case 'complete':
					ws.emit.chatSession(chatSessionId, 'chat:complete', {
						chatSessionId,
						processId: event.processId,
						timestamp: event.data.timestamp,
						seq: event.seq
					});
					// Cross-project notifications (stream-finished, presence) are handled
					// by the global stream:lifecycle listener at the module level.
					unsubscribe();
					break;

				case 'error':
					ws.emit.chatSession(chatSessionId, 'chat:error', {
						chatSessionId,
						processId: event.processId,
						error: event.data.error,
						timestamp: event.data.timestamp,
						seq: event.seq
					});
					unsubscribe();
					break;

				case 'cancelled':
					ws.emit.chatSession(chatSessionId, 'chat:error', {
						chatSessionId,
						processId: event.processId,
						error: 'Stream cancelled',
						timestamp: event.data.timestamp,
						seq: event.seq
					});
					unsubscribe();
					break;
			}
		} catch (err) {
			// Log but do NOT unsubscribe — one bad event must not kill the
			// entire stream subscription. The bridge between StreamManager
			// and the WS room would be permanently broken, causing the UI
			// to stop receiving stream output while the WS stays connected.
			debug.error('chat', 'Error handling stream event:', err);
		}
	};

	const stopForwarding = streamManager.subscribeToStream(streamId, handleStreamEvent);
	const unsubscribe = () => {
		stopForwarding();
		roomBridges.delete(streamId);
	};
	roomBridges.set(streamId, unsubscribe);

	// A stream that ended before it was bridged will never send the terminal
	// event that removes the bridge.
	const status = streamManager.getStream(streamId)?.status;
	if (status && status !== 'active') unsubscribe();
}

/**
 * Start a chat turn and announce it to the session room. Shared by a client's
 * `chat:stream` and the server-side message queue. Failures are reported to the
 * room as `chat:error` and resolve to null — the caller has nothing to attach.
 */
export async function startChatStream(request: StreamRequest): Promise<string | null> {
	// The client's projectPath is a view preference; the session's worktree is
	// the fact. Resolving server-side is what keeps an isolated session from
	// writing into the main tree when the two disagree.
	const workingRoot = resolveSessionPath(request.chatSessionId, request.projectPath);

	try {
		debug.log('chat', 'Starting chat stream:', {
			chatSessionId: request.chatSessionId,
			projectId: request.projectId,
			workingRoot
		});

		// One attachment rule for the web and every chat app: what the model
		// reads inline stays inline, anything else is saved and named.
		const prepared = await normalizeAttachments(request, workingRoot);
		const streamId = await streamManager.startStream({ ...prepared, projectPath: workingRoot });
		debug.log('chat', 'Stream started with ID:', streamId);

		// The connection event from startStream() fires before anyone subscribes,
		// so it is announced here. The user message reaches the room through the
		// bridge (it carries resume and the saved message id).
		const stream = streamManager.getStream(streamId);
		if (stream) {
			ws.emit.chatSession(request.chatSessionId, 'chat:connection', {
				chatSessionId: request.chatSessionId,
				processId: stream.processId,
				timestamp: stream.startedAt.toISOString(),
				seq: 1
			});
		}
		broadcastPresence().catch((err) => {
			debug.warn('chat', 'Presence broadcast error on chat stream start:', err);
		});

		return streamId;
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : 'Unknown error';
		debug.error('chat', 'Chat stream start error:', errorMessage);

		ws.emit.chatSession(request.chatSessionId, 'chat:error', {
			chatSessionId: request.chatSessionId,
			processId: crypto.randomUUID(),
			error: errorMessage,
			timestamp: new Date().toISOString()
		});
		return null;
	}
}

export const streamHandler = createRouter()
	// Join a chat session room (subscribe to chat events for this session)
	.on('chat:join-session', {
		data: t.Object({
			chatSessionId: t.String()
		})
	}, ({ data, conn }) => {
		requireSessionAccess(data.chatSessionId);
		// Leave all previous chat sessions first (1 session at a time per connection)
		ws.leaveAllChatSessions(conn);
		ws.joinChatSession(conn, data.chatSessionId);
		// Broadcast presence so all clients see updated chatSessionUsers
		broadcastPresence().catch((err) => {
			debug.warn('chat', 'Presence broadcast error after chat join-session:', err);
		});

		// Rehydrate rate-limit banners: replay only snapshots matching the
		// session's engine+account so banners are scoped to the active context.
		// In-memory state takes priority (most current); DB is the fallback for
		// sessions joined after a server restart.
		try {
			const userId = ws.getUserId(conn);
			const inMemoryModel = chatSessionModelState.get(data.chatSessionId);
			const inMemoryAccount = chatSessionAccountState.get(data.chatSessionId);
			const sessionEngine: string | undefined =
				inMemoryModel?.engine ?? sessionQueries.getById(data.chatSessionId)?.engine;
			const sessionAccountId: number | null =
				inMemoryAccount?.accountId ?? sessionQueries.getById(data.chatSessionId)?.account_id ?? null;

			const snapshots = streamManager.getAllActiveRateLimits().filter(snap => {
				if (sessionEngine && snap.engine !== sessionEngine) return false;
				if (sessionAccountId != null && snap.accountId !== sessionAccountId) return false;
				return true;
			});

			for (const snap of snapshots) {
				ws.emit.user(userId, 'chat:rate_limit', {
					chatSessionId: data.chatSessionId,
					engine: snap.engine,
					accountId: snap.accountId,
					status: snap.status,
					utilization: snap.utilization,
					resetsAt: snap.resetsAt,
					rateLimitType: snap.rateLimitType,
					timestamp: snap.receivedAt
				});
			}
		} catch (err) {
			debug.warn('chat', 'Failed to rehydrate rate-limit on join-session:', err);
		}
	})

	// Dismiss the active rate-limit snapshot for a given engine/account so the
	// banner stops re-hydrating on subsequent join-session calls.
	.on('chat:rate-limit-dismiss', {
		data: t.Object({
			engine: t.String(),
			accountId: t.Number()
		})
	}, ({ data }) => {
		if (!data.accountId) return;
		streamManager.dismissRateLimit(data.engine as EngineType, data.accountId);
	})

	// Leave a chat session room
	.on('chat:leave-session', {
		data: t.Object({
			chatSessionId: t.String()
		})
	}, ({ data, conn }) => {
		ws.leaveChatSession(conn, data.chatSessionId);
		// Broadcast presence so all clients see updated chatSessionUsers
		broadcastPresence().catch((err) => {
			debug.warn('chat', 'Presence broadcast error after chat leave-session:', err);
		});
	})

	// Start chat stream
	.on('chat:stream', {
		data: t.Object({
			sessionId: t.String(),
			chatSessionId: t.String(),
			projectPath: t.String(),
			prompt: t.Any(), // UserMessage object
			engine: t.Object({
				type: t.Union([t.Literal('claude-code'), t.Literal('opencode'), t.Literal('copilot'), t.Literal('codex'), t.Literal('qwen'), t.Literal('pi'), t.Literal('cline'), t.Literal('cursor')]),
				provider: t.String(),
				model: t.Object({
					id: t.String(),
					name: t.String()
				}),
				account: t.Object({
					id: t.Number(),
					name: t.String()
				})
			}),
			// Active Profile for this session (null = explicit none; absent = use
			// the project default). Persisted like engine/model.
			profileId: t.Optional(t.Union([t.Number(), t.Null()])),
			// Reasoning/thinking level for this session (native per engine; null/
			// absent = engine default). Persisted like engine/model.
			reasoningEffort: t.Optional(t.Union([t.String(), t.Null()]))
		})
	}, async ({ data, conn }) => {
		requireSessionAccess(data.chatSessionId);
		const projectId = ws.getProjectId(conn);

		// The WS user id is server-trusted and routes background Web Push to
		// the requester's devices. Missing
		// context must not break the stream — push is best-effort.
		let requestedByUserId: string | undefined;
		try {
			requestedByUserId = ws.getUserId(conn);
		} catch {
			requestedByUserId = undefined;
		}

		const streamId = await startChatStream({
			projectPath: data.projectPath,
			projectId,
			chatSessionId: data.chatSessionId,
			prompt: data.prompt,
			engine: data.engine,
			profileId: data.profileId,
			reasoningEffort: data.reasoningEffort,
			requestedByUserId
		});
		if (!streamId) return;

		// One bridge per stream, living until the stream ends — see bridgeStreamToRoom.
		bridgeStreamToRoom(streamId, data.chatSessionId, projectId);
	})

	// Reconnect to an active stream (after browser refresh / project switch)
	// Re-subscribes the new connection to receive live stream events
	.on('chat:reconnect', {
		data: t.Object({
			chatSessionId: t.String()
		})
	}, async ({ data, conn }) => {
		requireSessionAccess(data.chatSessionId);
		const projectId = ws.getProjectId(conn);

		try {
			const chatSessionId = data.chatSessionId;
			const streamState = streamManager.getSessionStream(chatSessionId, projectId);
			if (!streamState || streamState.status !== 'active') {
				// No active stream - nothing to reconnect
				return;
			}

			debug.log('chat', 'Reconnecting to active stream:', streamState.streamId);

			bridgeStreamToRoom(streamState.streamId, chatSessionId, projectId, { presenceOnConnection: false });

			// Send current state snapshot to chat session room so frontend can catch up
			ws.emit.chatSession(chatSessionId, 'chat:connection', {
				chatSessionId,
				processId: streamState.processId,
				timestamp: streamState.startedAt.toISOString(),
				seq: streamState.eventSeq
			});

		} catch (error) {
			debug.error('chat', 'Error reconnecting to stream:', error);
		}
	})

	// Handle AskUserQuestion answer from user.
	//
	// Routed to the engine's built-in resolveUserAnswer (Claude: canUseTool,
	// OpenCode: event hook). Codex has no callback hook in the SDK — when
	// the SDK adds native support, route it here too instead of resurrecting
	// the previous MCP-based fallback.
	.on('chat:ask-user-answer', {
		data: t.Object({
			chatSessionId: t.String(),
			toolUseId: t.String(),
			answers: t.Record(t.String(), t.String())
		})
	}, async ({ data, conn }) => {
		requireSessionAccess(data.chatSessionId);
		const projectId = ws.getProjectId(conn);

		try {
			debug.log('chat', 'WS chat:ask-user-answer received:', {
				chatSessionId: data.chatSessionId,
				toolUseId: data.toolUseId,
				answers: data.answers
			});

			const handled = streamManager.resolveUserAnswer(
				data.chatSessionId,
				projectId,
				data.toolUseId,
				data.answers
			);
			if (!handled) {
				debug.warn('chat', 'Failed to resolve user answer (no engine handler for this toolUseId)');
			}
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			debug.error('chat', 'WS chat:ask-user-answer error:', errorMessage);
		}
	})

	// Get active stream state (for reconnect after browser refresh / project switch)
	.http('chat:stream-state', {
		data: t.Object({
			chatSessionId: t.Optional(t.String())
		}),
		response: t.Object({
			streamId: t.String(),
			status: t.Union([
				t.Literal('active'),
				t.Literal('completed'),
				t.Literal('error'),
				t.Literal('cancelled')
			]),
			processId: t.String(),
			/**
			 * The stream's event sequence when this snapshot was taken. A client
			 * that already applied a newer event treats the snapshot as stale.
			 */
			seq: t.Optional(t.Number()),
			currentPartialText: t.Optional(t.String()),
			currentReasoningText: t.Optional(t.String()),
			/** The blocks those two texts belong to (see `chat:partial`). */
			partialBlock: t.Optional(t.Number()),
			reasoningBlock: t.Optional(t.Number()),
			error: t.Optional(t.String()),
			startedAt: t.String(),
			completedAt: t.Optional(t.String())
		})
	}, async ({ data, conn }) => {
		const projectId = ws.getProjectId(conn);

		if (data.chatSessionId) {
			requireSessionAccess(data.chatSessionId);
		}

		const streamState = data.chatSessionId
			? streamManager.getSessionStream(data.chatSessionId, projectId)
			: undefined;

		// Return a "not found" response instead of throwing
		// This happens normally when a stream was cancelled/completed and cleaned up
		if (!streamState) {
			return {
				streamId: data.chatSessionId || '',
				status: 'completed' as const,
				processId: '',
				currentPartialText: undefined,
				currentReasoningText: undefined,
				error: undefined,
				startedAt: new Date().toISOString(),
				completedAt: new Date().toISOString()
			};
		}

		return {
			streamId: streamState.streamId,
			status: streamState.status,
			processId: streamState.processId,
			// No message history here: the transcript is loaded through
			// messages:list-page, and a long turn's history (screenshots
			// included) made this reply megabytes — sent in chunks that newer
			// live events overtook, so the snapshot landed after the messages
			// it predated.
			seq: streamState.eventSeq,
			currentPartialText: streamState.currentPartialText,
			currentReasoningText: streamState.currentReasoningText,
			partialBlock: streamState.partialBlock,
			reasoningBlock: streamState.reasoningBlock,
			error: streamState.error,
			startedAt: streamState.startedAt.toISOString(),
			completedAt: streamState.completedAt?.toISOString()
		};
	})

	// Cancel stream
	.on('chat:cancel', {
		data: t.Object({
			sessionId: t.String(),
			chatSessionId: t.String()
		})
	}, async ({ data, conn }) => {
		requireSessionAccess(data.chatSessionId);
		const projectId = ws.getProjectId(conn);
		const chatSessionId = data.chatSessionId;

		try {
			// Find stream by session
			const streamState = streamManager.getSessionStream(chatSessionId, projectId);
			if (!streamState) {
				// Stream not found - could already be completed/cleaned up
				// Send cancellation to chat session room so frontend stops loading
				ws.emit.chatSession(chatSessionId, 'chat:cancelled', {
					chatSessionId,
					status: 'cancelled',
					processId: ''
				});
				broadcastPresence().catch((err) => {
					debug.warn('chat', 'Presence broadcast error after cancel (stream not found):', err);
				});
				return;
			}

			await streamManager.cancelStream(streamState.streamId);
			// Always send cancelled to chat session room to clear UI
			ws.emit.chatSession(chatSessionId, 'chat:cancelled', {
				chatSessionId,
				status: 'cancelled',
				processId: streamState.processId
			});
			// Always broadcast presence after cancel attempt to update all clients
			broadcastPresence().catch((err) => {
				debug.warn('chat', 'Presence broadcast error after stream cancel:', err);
			});
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			ws.emit.chatSession(chatSessionId, 'chat:error', {
				chatSessionId,
				processId: '',
				error: errorMessage,
				timestamp: new Date().toISOString()
			});
			broadcastPresence().catch((err) => {
				debug.warn('chat', 'Presence broadcast error after cancel exception:', err);
			});
		}
	})

	// Model sync - broadcast model changes to the other devices on the same chat session
	.on('chat:model-sync', {
		data: t.Object({
			senderId: t.String(),
			chatSessionId: t.String(),
			engine: t.String(),
			provider: t.String(),
			modelId: t.String(),
			modelName: t.String(),
			// The reasoning level travels with the model pick (it is re-seeded per
			// model), so other devices never end up on a level the model lacks.
			reasoningEffort: t.Optional(t.Union([t.String(), t.Null()])),
			// Per-tab id of the sender; lets the sender drop its own echo without
			// also dropping the same user's other tabs/devices.
			clientId: t.Optional(t.String())
		})
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		const chatSessionId = data.chatSessionId;

		// Store latest model state on server for late joiners / refresh
		chatSessionModelState.set(chatSessionId, {
			engine: data.engine,
			provider: data.provider,
			modelId: data.modelId,
			modelName: data.modelName,
			reasoningEffort: data.reasoningEffort,
			senderId: data.senderId
		});

		// Persist engine/model to the session record in the database
		// so refreshes and late joiners get the correct model
		try {
			sessionQueries.updateEngineModel(chatSessionId, data.engine, data.provider, data.modelId, data.modelName);
			if (data.reasoningEffort !== undefined) {
				sessionQueries.updateReasoning(chatSessionId, data.reasoningEffort);
			}
		} catch (err) {
			debug.error('chat', 'Failed to persist model sync to DB:', err);
		}

		// Broadcast to all users in the same chat session
		ws.emit.chatSession(chatSessionId, 'chat:model-sync', {
			senderId: data.senderId,
			clientId: data.clientId,
			chatSessionId,
			engine: data.engine,
			provider: data.provider,
			modelId: data.modelId,
			modelName: data.modelName,
			reasoningEffort: data.reasoningEffort
		});
	})

	// Account sync - broadcast account changes to the other devices on the same chat session
	.on('chat:account-sync', {
		data: t.Object({
			senderId: t.String(),
			chatSessionId: t.String(),
			accountId: t.Union([t.Number(), t.Null()]),
			accountName: t.Optional(t.Union([t.String(), t.Null()])),
			clientId: t.Optional(t.String())
		})
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		const chatSessionId = data.chatSessionId;

		// Store latest account state on server for late joiners / refresh
		chatSessionAccountState.set(chatSessionId, {
			accountId: data.accountId,
			senderId: data.senderId
		});

		// Persist account to the session record in the database
		try {
			sessionQueries.updateAccount(chatSessionId, data.accountId, data.accountName ?? null);
		} catch (err) {
			debug.error('chat', 'Failed to persist account sync to DB:', err);
		}

		// Broadcast to all users in the same chat session
		ws.emit.chatSession(chatSessionId, 'chat:account-sync', {
			senderId: data.senderId,
			clientId: data.clientId,
			chatSessionId,
			accountId: data.accountId,
			accountName: data.accountName ?? null
		});
	})

	// Collaborative reasoning-effort sync — broadcast + persist the per-session
	// reasoning/thinking level, mirroring chat:model-sync. Choosing a level is a
	// per-run choice like the model/account.
	.on('chat:reasoning-sync', {
		data: t.Object({
			senderId: t.String(),
			chatSessionId: t.String(),
			reasoningEffort: t.Union([t.String(), t.Null()]),
			clientId: t.Optional(t.String())
		})
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		const chatSessionId = data.chatSessionId;

		// Persist to the session record so refreshes and late joiners get it.
		try {
			sessionQueries.updateReasoning(chatSessionId, data.reasoningEffort);
		} catch (err) {
			debug.error('chat', 'Failed to persist reasoning sync to DB:', err);
		}

		// Broadcast to all users in the same chat session
		ws.emit.chatSession(chatSessionId, 'chat:reasoning-sync', {
			senderId: data.senderId,
			clientId: data.clientId,
			chatSessionId,
			reasoningEffort: data.reasoningEffort
		});
	})

	// Profile sync — broadcast + persist the per-session active profile,
	// mirroring chat:model-sync: choosing a profile is a run choice like the
	// model, not an edit of the profile itself.
	.on('chat:profile-sync', {
		data: t.Object({
			senderId: t.String(),
			chatSessionId: t.String(),
			profileId: t.Union([t.Number(), t.Null()]),
			clientId: t.Optional(t.String())
		})
	}, ({ data }) => {
		requireSessionAccess(data.chatSessionId);
		try {
			sessionQueries.updateProfile(data.chatSessionId, data.profileId);
		} catch (err) {
			debug.error('chat', 'Failed to persist profile sync to DB:', err);
		}
		ws.emit.chatSession(data.chatSessionId, 'chat:profile-sync', {
			senderId: data.senderId,
			clientId: data.clientId,
			chatSessionId: data.chatSessionId,
			profileId: data.profileId
		});
	})

	// Event declarations
	// The *-sync broadcasts carry chatSessionId so a listener can drop events
	// for a session it has just switched away from, and the sender's per-tab
	// clientId so only the sending tab ignores its own echo.
	.emit('chat:model-sync', t.Object({
		senderId: t.String(),
		clientId: t.Optional(t.String()),
		chatSessionId: t.String(),
		engine: t.String(),
		provider: t.String(),
		modelId: t.String(),
		modelName: t.String(),
		reasoningEffort: t.Optional(t.Union([t.String(), t.Null()]))
	}))

	.emit('chat:account-sync', t.Object({
		senderId: t.String(),
		clientId: t.Optional(t.String()),
		chatSessionId: t.String(),
		accountId: t.Union([t.Number(), t.Null()]),
		accountName: t.Union([t.String(), t.Null()])
	}))

	.emit('chat:profile-sync', t.Object({
		senderId: t.String(),
		clientId: t.Optional(t.String()),
		chatSessionId: t.String(),
		profileId: t.Union([t.Number(), t.Null()])
	}))

	.emit('chat:reasoning-sync', t.Object({
		senderId: t.String(),
		clientId: t.Optional(t.String()),
		chatSessionId: t.String(),
		reasoningEffort: t.Union([t.String(), t.Null()])
	}))

	.emit('chat:connection', t.Object({
		chatSessionId: t.String(),
		processId: t.String(),
		timestamp: t.String(),
		seq: t.Optional(t.Number())
	}))

	.emit('chat:message', t.Object({
		chatSessionId: t.String(),
		processId: t.String(),
		message: t.Any(), // SDKMessage
		usage: t.Optional(t.Any()),
		timestamp: t.String(),
		message_id: t.Optional(t.String()),
		parent_message_id: t.Optional(t.Union([t.String(), t.Null()])),
		engine: t.Optional(t.String()),
		seq: t.Optional(t.Number())
	}))

	.emit('chat:partial', t.Object({
		chatSessionId: t.String(),
		processId: t.String(),
		eventType: t.Union([
			t.Literal('start'),
			t.Literal('update'),
			t.Literal('end')
		]),
		/** Changes on every `start`; deltas only apply within their block. */
		block: t.Number(),
		/** Length of the block's text before `deltaText` (start/update). */
		offset: t.Optional(t.Number()),
		/** The block's full text — on `end` only. */
		partialText: t.Optional(t.String()),
		deltaText: t.String(),
		reasoning: t.Optional(t.Boolean()),
		timestamp: t.String(),
		seq: t.Optional(t.Number())
	}))

	.emit('chat:notification', t.Object({
		notification: t.Object({
			type: t.String(),
			title: t.String(),
			message: t.String(),
			icon: t.Optional(t.String())
		}),
		timestamp: t.String(),
		seq: t.Optional(t.Number())
	}))

	.emit('chat:rate_limit', t.Object({
		chatSessionId: t.String(),
		engine: t.String(),
		accountId: t.Number(),
		status: t.Union([t.Literal('allowed_warning'), t.Literal('rejected')]),
		utilization: t.Number(),
		resetsAt: t.Union([t.Number(), t.Null()]),
		rateLimitType: t.Union([
			t.Literal('five_hour'),
			t.Literal('seven_day'),
			t.Literal('seven_day_opus'),
			t.Literal('seven_day_sonnet'),
			t.Literal('overage'),
			t.Literal('seven_day_overage_included'),
			t.Null()
		]),
		timestamp: t.String(),
		seq: t.Optional(t.Number())
	}))

	.emit('chat:complete', t.Object({
		chatSessionId: t.String(),
		processId: t.String(),
		timestamp: t.String(),
		seq: t.Optional(t.Number())
	}))

	.emit('chat:error', t.Object({
		chatSessionId: t.String(),
		processId: t.String(),
		error: t.String(),
		timestamp: t.String(),
		seq: t.Optional(t.Number())
	}))

	.emit('chat:cancelled', t.Object({
		chatSessionId: t.String(),
		status: t.Literal('cancelled'),
		processId: t.Optional(t.String()),
		seq: t.Optional(t.Number())
	}))

	.emit('chat:messages-changed', t.Object({
		sessionId: t.String(),
		reason: t.String(),
		timestamp: t.String()
	}))

	// `projectName` / `sessionTitle` are resolved server-side and carried here
	// so the tab can word its local notification exactly like the background
	// push that replaces it. Optional because either row may be gone, and
	// because a tab left open across a server upgrade will not send them.
	.emit('chat:stream-finished', t.Object({
		projectId: t.String(),
		chatSessionId: t.String(),
		streamId: t.Optional(t.String()),
		status: t.Union([t.Literal('completed'), t.Literal('error'), t.Literal('cancelled')]),
		timestamp: t.String(),
		reason: t.Optional(t.String()),
		projectName: t.Optional(t.String()),
		sessionTitle: t.Optional(t.String())
	}))

	.emit('chat:waiting-input', t.Object({
		projectId: t.String(),
		chatSessionId: t.String(),
		toolUseId: t.String(),
		timestamp: t.String(),
		projectName: t.Optional(t.String()),
		sessionTitle: t.Optional(t.String())
	}))

	.emit('snapshot:captured', t.Object({
		projectId: t.String(),
		chatSessionId: t.String()
	}));

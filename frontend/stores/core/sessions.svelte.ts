/**
 * Sessions Store
 * All session and message-related state and functions
 *
 * State persistence: Server-side only
 * Session is determined by the shared session per project (sessions:get-shared)
 * No localStorage usage - server is single source of truth
 */

import type { ChatSession } from '$shared/types/database/schema';
import type { UnifiedMessage, UserMessage } from '$shared/types/unified';
import ws, { onWsReconnect } from '$frontend/utils/ws';
import { projectState } from './projects.svelte';
import { resetEditModeQuietly } from '$frontend/stores/ui/edit-mode.svelte';
import { setupMessageQueueListener } from '$frontend/stores/ui/message-queue.svelte';
import { markSessionUnread, markSessionRead, clearSessionState, syncGlobalStateFromSession, appState } from '$frontend/stores/core/app.svelte';
import { showError } from '$frontend/stores/ui/notification.svelte';
import { debug } from '$shared/utils/logger';
import { aiChangesState, loadAiChanges, clearAiChanges } from '$frontend/stores/features/ai-changes.svelte';

/**
 * Frontend-only streaming message for assistant text or reasoning.
 * Created by chat.service.ts during active streaming, replaced by the
 * corresponding AssistantMessage or ReasoningMessage when the backend
 * delivers the full message. The `reasoning` flag distinguishes thinking
 * placeholders from regular text placeholders so both can coexist in a turn.
 */
export interface StreamingMessage {
	type: 'stream_event';
	processId: string;
	text: string;
	createdAt: string;
	reasoning?: boolean;
	/** The streamed block `text` belongs to (see `chat:partial`). */
	block?: number;
}

/**
 * Frontend-only optimistic user message.
 * Shown immediately after sending, replaced by the server-confirmed message.
 */
export interface OptimisticUserMessage extends UserMessage {
	optimistic: true;
	optimisticId: string;
}

/** Union of all message types that can appear in the frontend messages array */
export type FrontendMessage = UnifiedMessage | StreamingMessage | OptimisticUserMessage;

interface SessionState {
	sessions: ChatSession[];
	currentSession: ChatSession | null;
	messages: FrontendMessage[];
	/**
	 * Which session `messages` currently holds.
	 *
	 * `currentSession` moves the instant the user switches, while the transcript
	 * arrives one round trip later — so for that window the two disagree, and
	 * anything that reads `messages` "for the current session" is reading the
	 * previous chat. Live stream events and stream catchup both check this
	 * before they write, which is what stops one chat's pending question from
	 * being reported against another (see chat.service.ts::ownerOf).
	 */
	messagesSessionId: string | null;
	isLoading: boolean;
	error: string | null;
	/** True if the current session has message history (even if HEAD is null after restore to initial) */
	hasMessageHistory: boolean;
	/**
	 * Whether the branch has messages older than `messages[0]` that are not
	 * loaded. A chat loads its latest page and pages back on demand
	 * (backend/chat/message-pages.ts); see `fetchOlderPage`.
	 */
	hasOlderMessages: boolean;
	/** Every user prompt on the branch, loaded or not — the navigation rail. */
	promptIndex: PromptIndexEntry[];
	/**
	 * Task-tool calls and results older than the loaded messages. The task
	 * widget replays them with `messages` to get what the whole branch says.
	 */
	taskHistory: UnifiedMessage[];
}

export interface PromptIndexEntry {
	messageId: string;
	text: string;
	createdAt: string;
}

/** A page of older messages, fetched but not yet applied. */
export interface OlderPage {
	sessionId: string;
	messages: UnifiedMessage[];
	hasMore: boolean;
}

// Session state using Svelte 5 runes
export const sessionState = $state<SessionState>({
	sessions: [],
	currentSession: null,
	messages: [],
	messagesSessionId: null,
	isLoading: false,
	error: null,
	hasMessageHistory: false,
	hasOlderMessages: false,
	promptIndex: [],
	taskHistory: []
});

// ========================================
// DERIVED VALUES
// ========================================

export function hasSessions() {
	return sessionState.sessions.length > 0;
}

export function currentSessionId() {
	return sessionState.currentSession?.id || '';
}

/**
 * The session that owns the transcript on screen.
 *
 * Anything acting on a rendered message — answering its AskUserQuestion,
 * clearing the waiting flag it set — belongs to THIS session, not to
 * `currentSession`: a switch moves that one a round trip before the new
 * transcript replaces the old one, and in that window the messages still being
 * rendered are the previous chat's.
 */
export function renderedSessionId() {
	return sessionState.messagesSessionId || '';
}

export function messageCount() {
	return sessionState.messages.length;
}

// ========================================
// SESSION MANAGEMENT
// ========================================

/**
 * Bumped by every change of the chat on screen. Opening a chat takes several
 * round trips, and an answer that arrives after the user moved on must be
 * dropped: applied late, it put one project's chat — its messages, its changed
 * files, and an Undo acting on them — inside another project.
 */
let viewGeneration = 0;

export async function setCurrentSession(session: ChatSession | null, skipLoadMessages: boolean = false) {
	// A chat is only ever shown in its own project. A caller that fetched it
	// before the user opened another project has been overtaken.
	const openProjectId = projectState.currentProject?.id;
	if (session && openProjectId && session.project_id !== openProjectId) {
		debug.warn('session', `Not opening chat ${session.id}: another project is open now`);
		return;
	}

	const view = ++viewGeneration;
	const previousSessionId = sessionState.currentSession?.id;
	sessionState.currentSession = session;

	// Edit mode is per session: the previous session's edit stays on the server
	// for when the user comes back, and the composer restores this one's.
	if (previousSessionId !== session?.id) resetEditModeQuietly();

	// Re-derive the global convenience flags from the session now on screen.
	// Without this the previous session's state (e.g. isWaitingInput) lingers
	// and leaks into the newly-viewed session/project. A genuinely-waiting
	// session re-detects its state via catchupActiveStream on switch.
	syncGlobalStateFromSession(session?.id ?? null);

	// The changed files on screen are the previous chat's until this one's load.
	if (aiChangesState.sessionId !== (session?.id ?? null)) clearAiChanges();

	// Rooms move before anything is awaited, so a switch overtaken halfway
	// never leaves this client in the room of a chat it passed through.
	if (previousSessionId && previousSessionId !== session?.id) {
		ws.emit('chat:leave-session', { chatSessionId: previousSessionId });
	}
	if (session) {
		// Join new chat session room (receive session-scoped events)
		ws.emit('chat:join-session', { chatSessionId: session.id });
	}

	// Point the workspace at the tree this session runs in, before anything else
	// asks the server for files, terminals or preview tabs.
	const { syncWorktreeContextFromSession } = await import('$frontend/stores/features/worktrees.svelte');
	if (view !== viewGeneration) return;
	await syncWorktreeContextFromSession(session);
	if (view !== viewGeneration) return;

	// Clear unread status when viewing a session
	if (session) {
		markSessionRead(session.id);
	}

	if (session) {
		// Persist current session to server for refresh restore (server is single source of truth)
		ws.emit('sessions:set-current', { sessionId: session.id });

		// Refresh session data from server to get latest engine/model
		// (may have been set by a stream from another device or not yet synced)
		try {
			const response = await ws.http('sessions:get', { id: session.id });
			if (view !== viewGeneration) return;
			if (response?.session) {
				const freshSession = response.session as ChatSession;
				// Update local session list with fresh data
				const idx = sessionState.sessions.findIndex(s => s.id === session.id);
				if (idx !== -1) {
					sessionState.sessions[idx] = freshSession;
				}
				sessionState.currentSession = freshSession;

				await syncWorktreeContextFromSession(freshSession);
			}
		} catch {
			// Ignore - proceed with existing session data
		}
		if (view !== viewGeneration) return;

		// Load messages for this session (skip if we're restoring and already have
		// messages — those already belong to this session, so claim them).
		if (skipLoadMessages) {
			sessionState.messagesSessionId = session.id;
			// Messages were kept, but the checkpoint they sit on may not be: this is
			// the restore path, and which turns are on the active path is exactly
			// what a restore changes.
			void loadAiChanges(session.id);
		} else {
			await loadMessagesForSession(session.id);
		}

		debug.log('session', 'Session set:', session.id);
	} else {
		// Clear messages when no session
		resetBranchExtras();
		sessionState.messages = [];
		sessionState.messagesSessionId = null;
		clearAiChanges();
		debug.log('session', 'Session cleared');
	}
}

export async function createSession(projectId: string, title: string, forceNew: boolean = false, worktreeId?: string | null): Promise<ChatSession | null> {
	try {
		// A new chat inherits the tree the user is currently working in, unless the
		// caller names one explicitly.
		const { worktreeState } = await import('$frontend/stores/features/worktrees.svelte');
		const targetWorktreeId = worktreeId === undefined ? worktreeState.activeId : worktreeId;

		// For shared sessions, we want to get or create a shared session for the project
		const session = await ws.http('sessions:get-shared', { forceNew, worktreeId: targetWorktreeId });

		// When forceNew is true, mark all other sessions for this project as ended in frontend state
		// This ensures switching projects and back won't restore the old session
		if (forceNew) {
			const now = new Date().toISOString();
			for (let i = 0; i < sessionState.sessions.length; i++) {
				const s = sessionState.sessions[i];
				if (s.project_id === projectId && s.id !== session.id && !s.ended_at) {
					sessionState.sessions[i] = { ...s, ended_at: now };
				}
			}
		}

		// Check if session already exists in state
		const existingIndex = sessionState.sessions.findIndex(s => s.id === session.id);
		if (existingIndex === -1) {
			sessionState.sessions.push(session);
		} else {
			// Update existing session
			sessionState.sessions[existingIndex] = session;
		}
		return session;
	} catch (error) {
		debug.error('session', 'Error creating session:', error);
		return null;
	}
}

export async function createNewChatSession(projectId: string, worktreeId?: string | null): Promise<ChatSession | null> {
	// Force create a new session (ends current shared session if exists)
	return createSession(projectId, 'New Chat Session', true, worktreeId);
}

export function updateSession(updatedSession: ChatSession) {
	const index = sessionState.sessions.findIndex((s) => s.id === updatedSession.id);
	if (index !== -1) {
		sessionState.sessions[index] = updatedSession;

		// Update current session if it's the same
		if (sessionState.currentSession?.id === updatedSession.id) {
			sessionState.currentSession = updatedSession;
		}
	}
}

/**
 * Apply a rename or a pin. Only those fields change, in place: replacing the
 * whole session would also hand the composer the server's model and account, and
 * undo a choice made on this device that no message has saved yet.
 */
export function applySessionLabel(sessionId: string, label: { title?: string | null; pinnedAt: string | null }) {
	const listed = sessionState.sessions.find((s) => s.id === sessionId);
	const current = sessionState.currentSession?.id === sessionId ? sessionState.currentSession : null;
	for (const session of [listed, current]) {
		if (!session) continue;
		session.title = label.title ?? undefined;
		session.pinned_at = label.pinnedAt;
	}
}

export function removeSession(sessionId: string) {
	// Use splice for granular Svelte 5 reactivity — only the removed element
	// triggers DOM updates, preventing full-list re-render flicker.
	const index = sessionState.sessions.findIndex((s) => s.id === sessionId);
	if (index !== -1) {
		sessionState.sessions.splice(index, 1);
	}

	// Clear all app-level state for this session (unread, process state)
	clearSessionState(sessionId);

	// Clear current session if it's the one being removed
	if (sessionState.currentSession?.id === sessionId) {
		viewGeneration++;
		sessionState.currentSession = null;
		resetBranchExtras();
		sessionState.messages = [];
		sessionState.messagesSessionId = null;
		clearAiChanges();
	}
}

export async function endSession(sessionId: string) {
	const session = sessionState.sessions.find((s) => s.id === sessionId);
	if (session && !session.ended_at) {
		try {
			const updatedSession = await ws.http('sessions:update', {
				id: sessionId,
				end_session: true
			});

			updateSession(updatedSession);
		} catch (error) {
			debug.error('session', 'Error ending session:', error);
		}
	}
}

// ========================================
// MESSAGE MANAGEMENT
// ========================================

export function addMessage(message: UnifiedMessage): void {
	sessionState.messages.push(message);
}

export function updateMessages(messages: FrontendMessage[]) {
	sessionState.messages = messages;
}

/** Forget everything loaded about a branch beyond `messages` itself. */
function resetBranchExtras() {
	messagesGeneration++;
	olderPageRequest = null;
	sessionState.hasOlderMessages = false;
	sessionState.promptIndex = [];
	sessionState.taskHistory = [];
}

export function clearMessages() {
	resetBranchExtras();
	sessionState.messages = [];
	sessionState.messagesSessionId = null;
	sessionState.hasMessageHistory = false;
	clearAiChanges();
}

/**
 * Bumped whenever `messages` is replaced wholesale, so a page or index that
 * arrives afterwards for the previous load is dropped instead of mixed in.
 */
let messagesGeneration = 0;
let olderPageRequest: Promise<OlderPage | null> | null = null;

/** Messages a page holds at least (the server extends it to a safe boundary). */
const PAGE_SIZE = 80;

/** The message id older pages are requested before — the oldest saved one loaded. */
function oldestLoadedId(): string | null {
	for (const message of sessionState.messages) {
		if (message.type === 'stream_event' || 'optimistic' in message) continue;
		const id = (message as { messageId?: string }).messageId;
		if (id) return id;
	}
	return null;
}

/** The prompt index and older task tools for the branch now loaded. */
async function loadBranchExtras(sessionId: string, generation: number) {
	const beforeId = sessionState.hasOlderMessages ? oldestLoadedId() : null;
	const [prompts, taskHistory] = await Promise.all([
		ws.http('messages:list-prompts', { session_id: sessionId }).catch((error) => {
			debug.warn('session', 'Could not load the prompt index:', error);
			return [] as PromptIndexEntry[];
		}),
		beforeId
			? ws.http('messages:list-task-history', { session_id: sessionId, before_id: beforeId }).catch((error) => {
					debug.warn('session', 'Could not load older task history:', error);
					return [] as UnifiedMessage[];
				})
			: Promise.resolve([] as UnifiedMessage[])
	]);
	if (generation !== messagesGeneration) return;
	sessionState.promptIndex = prompts;
	sessionState.taskHistory = taskHistory as UnifiedMessage[];
}

/**
 * Fetch the page of messages just older than the loaded ones, without applying
 * it. Null when there is nothing older or the chat changed meanwhile. Applying
 * is separate (`applyOlderPage`) so the caller can shift its view in the same
 * synchronous step and the list never visibly jumps. With `untilId` the page
 * reaches back to that message in the same request.
 */
export function fetchOlderPage(untilId?: string): Promise<OlderPage | null> {
	// A request already in flight is shared; a caller that needs to reach a
	// specific message simply asks again once it lands.
	if (olderPageRequest) return olderPageRequest;
	const sessionId = sessionState.messagesSessionId;
	const beforeId = oldestLoadedId();
	if (!sessionId || !beforeId || !sessionState.hasOlderMessages) return Promise.resolve(null);

	const generation = messagesGeneration;
	const request = ws
		.http('messages:list-page', {
			session_id: sessionId,
			before_id: beforeId,
			limit: PAGE_SIZE,
			...(untilId ? { until_id: untilId } : {})
		})
		.then((page) => {
			if (generation !== messagesGeneration || sessionState.messagesSessionId !== sessionId) return null;
			return { sessionId, messages: page.messages as UnifiedMessage[], hasMore: page.hasMore };
		})
		.catch((error) => {
			debug.error('session', 'Error loading older messages:', error);
			if (generation === messagesGeneration) showError('Could not load older messages', 'Scroll up or pick a message again to retry.');
			return null;
		})
		.finally(() => {
			if (olderPageRequest === request) olderPageRequest = null;
		});
	olderPageRequest = request;
	return request;
}

/**
 * Put a fetched older page in front of the loaded messages. Returns how many
 * messages were added (0 when the page no longer belongs to the chat on screen).
 */
export function applyOlderPage(page: OlderPage): number {
	if (page.sessionId !== sessionState.messagesSessionId) return 0;
	const loaded = new Set(
		sessionState.messages.map((message) => (message as { messageId?: string }).messageId).filter(Boolean)
	);
	const fresh = page.messages.filter((message) => !loaded.has((message as { messageId?: string }).messageId));
	sessionState.hasOlderMessages = page.hasMore;
	if (fresh.length === 0) return 0;

	// Mutate in place: the loaded messages keep their identity (live stream
	// placeholders are held by reference elsewhere).
	sessionState.messages.unshift(...fresh);

	// Task history only covers what is NOT loaded.
	const nowLoaded = new Set(fresh.map((message) => (message as { messageId?: string }).messageId));
	sessionState.taskHistory = sessionState.taskHistory.filter(
		(message) => !nowLoaded.has((message as { messageId?: string }).messageId)
	);
	return fresh.length;
}

/** Whether a message is loaded. */
export function isMessageLoaded(messageId: string): boolean {
	return sessionState.messages.some((message) => (message as { messageId?: string }).messageId === messageId);
}

/**
 * Load a chat's latest page of messages (older ones are paged in on demand)
 * together with its prompt index and older task history. Does nothing when
 * another chat was opened before the answer came.
 */
export async function loadMessagesForSession(sessionId: string) {
	const view = viewGeneration;
	try {
		const page = await ws.http('messages:list-page', { session_id: sessionId, limit: PAGE_SIZE });
		if (view !== viewGeneration) return;
		const response = page?.messages;

		if (response && Array.isArray(response)) {
			// Messages from server already have correct UnifiedMessage shape
			resetBranchExtras();
			const generation = messagesGeneration;
			sessionState.messages = response as UnifiedMessage[];
			sessionState.messagesSessionId = sessionId;
			sessionState.hasOlderMessages = page.hasMore;
			void loadBranchExtras(sessionId, generation);

			if (response.length > 0) {
				sessionState.hasMessageHistory = true;
			} else {
				// HEAD might be null (restored to initial) — check if session has any messages at all
				const allResponse = await ws.http('messages:list', { session_id: sessionId, include_all: true });
				if (view !== viewGeneration) return;
				sessionState.hasMessageHistory = Array.isArray(allResponse) && allResponse.length > 0;
			}
		} else {
			resetBranchExtras();
			sessionState.messages = [];
			sessionState.messagesSessionId = sessionId;
			sessionState.hasMessageHistory = false;
		}
	} catch (error) {
		if (view !== viewGeneration) return;
		debug.error('session', 'Error loading messages:', error);
		resetBranchExtras();
		sessionState.messages = [];
		sessionState.messagesSessionId = null;
		sessionState.hasMessageHistory = false;
	} finally {
		// Re-read which turns changed what. This runs on every message load, which
		// includes a checkpoint restore — the restore moves HEAD, and the turns
		// that are no longer on the active path describe files that no longer
		// carry their changes.
		if (view === viewGeneration) void loadAiChanges(sessionId);
	}
}

// ========================================
// DATA LOADING
// ========================================

export async function loadSessions() {
	sessionState.isLoading = true;
	sessionState.error = null;

	try {
		const response = await ws.http('sessions:list');

		if (response) {
			const { sessions, currentSessionId, unreadSessionIds } = response;
			sessionState.sessions = sessions;

			// Restore unread session state from backend
			debug.log('session', '[unread] loadSessions received unreadSessionIds:', unreadSessionIds);
			if (unreadSessionIds && Array.isArray(unreadSessionIds) && unreadSessionIds.length > 0) {
				const next = new Map(appState.unreadSessions);
				for (const { sessionId, projectId } of unreadSessionIds) {
					next.set(sessionId, projectId);
				}
				appState.unreadSessions = next;
				debug.log('session', '[unread] Restored unread sessions:', Array.from(appState.unreadSessions.entries()));
			}

			// Auto-restore: find the active session for the current project
			if (!sessionState.currentSession) {
				const currentProject = projectState.currentProject;
				if (currentProject) {
					const projectSessions = sessions.filter(
						(s: ChatSession) => s.project_id === currentProject.id && !s.ended_at
					);

					if (projectSessions.length > 0) {
						// Try server-saved session first (preserves user's session across refresh)
						let targetSession: ChatSession | null = null;
						if (currentSessionId) {
							targetSession = projectSessions.find(
								(s: ChatSession) => s.id === currentSessionId
							) || null;
						}

						// Fall back to most recent active session
						if (!targetSession) {
							targetSession = projectSessions.sort((a: ChatSession, b: ChatSession) =>
								new Date(b.started_at).getTime() - new Date(a.started_at).getTime()
							)[0];
						}

						debug.log('session', 'Auto-restoring session for project:', targetSession.id);
						// Messages first: adopting the session triggers catchupActiveStream,
						// and loadMessagesForSession would overwrite what it injected.
						const view = viewGeneration;
						await loadMessagesForSession(targetSession.id);
						// Another chat or project was opened meanwhile: that one stays.
						if (view !== viewGeneration) return;
						// Adopt via setCurrentSession, not a direct assignment: it re-points the
						// workspace at the session's tree, joins the chat room and clears unread.
						// Assigning skipped all three, so a refresh in a worktree returned to Main.
						await setCurrentSession(targetSession, true);
					}
				}
			}
		} else {
			sessionState.error = 'Failed to load sessions';
		}
	} catch (error) {
		debug.error('session', 'Error loading sessions:', error);
		sessionState.error = `Error loading sessions: ${error}`;
	} finally {
		sessionState.isLoading = false;
	}
}

// ========================================
// UTILITY FUNCTIONS
// ========================================

export function getSessionsForProject(projectId: string): ChatSession[] {
	return sessionState.sessions.filter((session) => session.project_id === projectId);
}

export function getRecentSessions(limit: number = 10): ChatSession[] {
	return sessionState.sessions
		.sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime())
		.slice(0, limit);
}

/**
 * Reload sessions for the current project from the server.
 * Called when the user switches projects so session list stays in sync.
 */
export async function reloadSessionsForProject(): Promise<string | null> {
	try {
		const response = await ws.http('sessions:list');
		if (response) {
			const { sessions, currentSessionId, unreadSessionIds } = response;
			// Merge: keep sessions from other projects, replace sessions for current project
			const currentProjectId = projectState.currentProject?.id;
			if (currentProjectId) {
				const otherProjectSessions = sessionState.sessions.filter(
					(s: ChatSession) => s.project_id !== currentProjectId
				);
				sessionState.sessions = [...otherProjectSessions, ...sessions];
			} else {
				sessionState.sessions = sessions;
			}

			// Restore unread session state from backend
			if (unreadSessionIds && Array.isArray(unreadSessionIds)) {
				const next = new Map(appState.unreadSessions);
				for (const { sessionId, projectId } of unreadSessionIds) {
					next.set(sessionId, projectId);
				}
				appState.unreadSessions = next;
			}

			return currentSessionId || null;
		}
	} catch (error) {
		debug.error('session', 'Error reloading sessions:', error);
	}
	return null;
}

// ========================================
// COLLABORATIVE LISTENERS
// ========================================

/**
 * Setup WebSocket listeners that keep the session list in sync across devices:
 * sessions created, changed or deleted elsewhere, and messages rewritten elsewhere.
 */
function setupSyncListeners() {
	// Re-join chat session room after WebSocket reconnection.
	// Without this, the new connection is not in the session room and
	// misses all chat events (stream, partial, complete, input sync, etc.).
	onWsReconnect(() => {
		if (sessionState.currentSession?.id) {
			ws.emit('chat:join-session', { chatSessionId: sessionState.currentSession.id });
			debug.log('session', 'Re-joined chat session room after reconnection:', sessionState.currentSession.id);
		}
	});

	// Listen for sessions created on another device.
	// Does NOT auto-switch — adds session to list and shows notification.
	ws.on('sessions:session-available', async (data: { session: ChatSession }) => {
		debug.log('session', 'New session available in project:', data.session.id);

		const { session } = data;

		// Add to sessions list (don't switch)
		const existingIndex = sessionState.sessions.findIndex(s => s.id === session.id);
		if (existingIndex === -1) {
			sessionState.sessions.push(session);
		} else {
			sessionState.sessions[existingIndex] = session;
		}

		// Mark as unread if it's not the current session
		if (session.id !== sessionState.currentSession?.id) {
			markSessionUnread(session.id, session.project_id);
		}
	});

	// Listen for sessions renamed, pinned or unpinned on another device
	ws.on('sessions:session-updated', (data: { sessionId: string; title: string | null; pinnedAt: string | null }) => {
		applySessionLabel(data.sessionId, data);
	});

	// Listen for session deletions made on another device
	ws.on('sessions:session-deleted', (data: { sessionId: string; projectId: string }) => {
		debug.log('session', 'Session deleted on another device:', data.sessionId);
		removeSession(data.sessionId);
	});

	// Listen for messages-changed broadcasts (undo/redo/edit on another device)
	ws.on('chat:messages-changed', async (data: { sessionId: string; reason: string; timestamp: string }) => {
		debug.log('session', `Messages changed (${data.reason}) for session: ${data.sessionId}`);

		// Reload messages if we're viewing the affected session
		if (sessionState.currentSession?.id === data.sessionId) {
			await loadMessagesForSession(data.sessionId);
		}
	});
}

// ========================================
// INITIALIZATION
// ========================================

export async function initializeSessions() {
	// Setup sync listeners first (no await needed)
	setupSyncListeners();
	setupMessageQueueListener();

	// Skip loading if no project is active — both calls require WS project context
	if (!projectState.currentProject) {
		debug.log('session', 'No active project, skipping session load');
		return;
	}

	// Edit mode and drafts are restored per session by the composer
	await loadSessions();
	debug.log('session', 'Sessions initialized');
}

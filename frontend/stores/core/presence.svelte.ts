/**
 * Presence Store
 * Shared reactive state for project status (the chat streams running in each
 * project). Subscribes once to projectStatusService, shared across all components
 *
 * Also provides unified helpers for status indicators so all components
 * read from one place (merges backend presence + frontend app state).
 */

import { projectStatusService, type ProjectStatus } from '$frontend/services/project/status.service';
import { appState, markSessionUnread, hasUnreadSessionsForProject } from '$frontend/stores/core/app.svelte';
import { sessionState } from '$frontend/stores/core/sessions.svelte';
import { nextClockOffset } from '$frontend/utils/chat/background-tasks';
import type { EngineActivityStatus, TrackedBackgroundTask } from '$shared/types/unified';

// Shared reactive state
export const presenceState = $state<{
	statuses: Map<string, ProjectStatus>;
	/** How far this device's clock is ahead of the server's, in ms (null until the first update). */
	clockOffset: number | null;
}>({
	statuses: new Map(),
	clockOffset: null
});

/** A moment of this device's clock on the server's, which stamps every start time and retry. */
export function toServerTime(localMs: number): number {
	return localMs - (presenceState.clockOffset ?? 0);
}

let subscribed = false;

/**
 * Initialize presence subscription (call once at app level)
 */
export function initPresence() {
	if (subscribed) return;
	subscribed = true;

	projectStatusService.onStatusUpdate((statuses, sentAt) => {
		presenceState.clockOffset = nextClockOffset(presenceState.clockOffset, Date.now() - sentAt);
		const currentSessionId = sessionState.currentSession?.id;
		const statusMap = new Map<string, ProjectStatus>();
		statuses.forEach((status) => {
			statusMap.set(status.projectId, status);

			// Mark non-current sessions with active streams as unread
			if (status.streams) {
				for (const stream of status.streams) {
					if (stream.status === 'active' && stream.chatSessionId !== currentSessionId) {
						markSessionUnread(stream.chatSessionId, status.projectId);
					}
				}
			}
		});
		presenceState.statuses = statusMap;
	});
}

/**
 * Get presence status for a specific project
 */
export function getProjectPresence(projectId: string): ProjectStatus | undefined {
	return presenceState.statuses.get(projectId);
}

// ========================================
// UNIFIED STATUS HELPERS
// ========================================

/**
 * Check if a chat session is waiting for user input.
 * Merges two sources so the result is always up-to-date:
 *   1. Frontend appState.sessionStates (instant, set by chat stream events)
 *   2. Backend presenceState (works for background / other-project sessions)
 */
export function isSessionWaitingInput(chatSessionId: string, projectId?: string): boolean {
	// Frontend app state — immediate for the active session
	if (appState.sessionStates[chatSessionId]?.isWaitingInput) return true;

	// Backend presence — covers background & cross-project sessions
	if (projectId) {
		const status = presenceState.statuses.get(projectId);
		if (status?.streams?.some(
			(s: any) => s.status === 'active' && s.chatSessionId === chatSessionId && s.isWaitingInput
		)) return true;
	} else {
		// No projectId provided — search all projects
		for (const status of presenceState.statuses.values()) {
			if (status.streams?.some(
				(s: any) => s.status === 'active' && s.chatSessionId === chatSessionId && s.isWaitingInput
			)) return true;
		}
	}

	return false;
}

/**
 * What a chat session's AI has running: while a turn runs, the commands and
 * agents it waits on and the background work its engine started (running, then
 * the last few that ended); at any time, the processes it left running that
 * Clopen found (backend/agent-processes). With the project known, processes
 * the project's other chats keep running are listed too (`fromOtherChat`) —
 * a dev server started in one chat serves them all, and every engine is told
 * about it, so a chat that uses it would otherwise show nothing running.
 */
export function getSessionBackgroundTasks(chatSessionId: string, projectId?: string): TrackedBackgroundTask[] {
	const statuses = projectId ? [presenceState.statuses.get(projectId)] : [...presenceState.statuses.values()];
	for (const status of statuses) {
		if (!status) continue;
		const stream = status.streams?.find((s) => s.status === 'active' && s.chatSessionId === chatSessionId);
		const processes = status.agentProcesses ?? [];
		const detected = processes.filter((p) => p.chatSessionId === chatSessionId);
		const shared = projectId
			? processes
				.filter((p) => p.chatSessionId !== chatSessionId && p.status === 'running')
				.map((p) => ({ ...p, fromOtherChat: true }))
			: [];
		if (stream || detected.length > 0 || shared.length > 0) {
			return [...(stream?.backgroundTasks ?? []), ...detected, ...shared];
		}
	}
	return [];
}

/** When a chat session's running turn started, on the server's clock. Null when none runs. */
export function getSessionTurnStart(chatSessionId: string, projectId?: string): number | null {
	const statuses = projectId ? [presenceState.statuses.get(projectId)] : [...presenceState.statuses.values()];
	for (const status of statuses) {
		const stream = status?.streams?.find((s) => s.status === 'active' && s.chatSessionId === chatSessionId);
		if (stream) return Date.parse(stream.startedAt);
	}
	return null;
}

/**
 * Why a chat session's running turn is stuck — the engine is retrying a failed
 * model request, or nothing has come from it for a while. Null while output
 * flows (and for sessions with no active stream).
 */
export function getSessionEngineStatus(chatSessionId: string, projectId?: string): EngineActivityStatus | null {
	const statuses = projectId ? [presenceState.statuses.get(projectId)] : [...presenceState.statuses.values()];
	for (const status of statuses) {
		const stream = status?.streams?.find((s) => s.status === 'active' && s.chatSessionId === chatSessionId);
		if (stream) return stream.engineStatus ?? null;
	}
	return null;
}

/**
 * Get the status indicator color for a project.
 * Priority (highest wins when multiple sessions exist):
 * - Green (bg-emerald-500)  : at least one stream actively processing
 * - Amber (bg-amber-500)    : all active streams waiting for user input
 * - Blue  (bg-blue-500)     : session(s) with unread activity
 * - Gray  (bg-slate-500/30) : idle
 *
 * Merges backend presence with frontend app state for accuracy.
 */
export function getProjectStatusColor(projectId: string): string {
	const status = presenceState.statuses.get(projectId);

	const activeStreams = status?.streams?.filter((s: any) => s.status === 'active') ?? [];

	if (activeStreams.length > 0) {
		// Green wins: at least one stream is actively processing (not waiting)
		const hasProcessing = activeStreams.some((s: any) =>
			!s.isWaitingInput && !appState.sessionStates[s.chatSessionId]?.isWaitingInput
		);
		if (hasProcessing) return 'bg-emerald-500';

		// All active streams are waiting for input
		return 'bg-amber-500';
	}

	// Check for unread sessions in this project, excluding the currently viewed session
	const currentSessionId = sessionState.currentSession?.id;
	if (hasUnreadSessionsForProject(projectId, currentSessionId)) return 'bg-blue-500';

	return 'bg-slate-500/30';
}

/** What each colour of {@link getProjectStatusColor} means, most telling first. */
const PROJECT_STATUSES = [
	{ color: 'bg-emerald-500', label: 'A chat is running' },
	{ color: 'bg-amber-500', label: 'A chat is waiting for you' },
	{ color: 'bg-blue-500', label: 'Unread messages' }
];

/** One indicator for several projects, e.g. those inside a folded group; null when all are idle. */
export function getProjectsStatus(projectIds: string[]): { color: string; label: string } | null {
	const colors = new Set(projectIds.map(getProjectStatusColor));
	return PROJECT_STATUSES.find((status) => colors.has(status.color)) ?? null;
}

/**
 * Which tree a chat session belongs to (null = the main project tree).
 * Presence wins over the local session list: a session started in another tab
 * reaches presence before it reaches `sessionState.sessions`.
 */
function sessionWorktreeId(chatSessionId: string, status: ProjectStatus | undefined): string | null {
	const stream = status?.streams?.find((s: any) => s.chatSessionId === chatSessionId);
	if (stream && stream.worktreeId !== undefined) return stream.worktreeId ?? null;

	return sessionState.sessions.find((s) => s.id === chatSessionId)?.worktree_id ?? null;
}

/**
 * Same indicator as {@link getProjectStatusColor}, narrowed to one tree, so the
 * worktree list can show which tree is busy instead of only that the project is.
 * `worktreeId` of null means the main project tree.
 */
export function getWorktreeStatusColor(projectId: string, worktreeId: string | null): string {
	const status = presenceState.statuses.get(projectId);
	const inTree = (id: string | null | undefined) => (id ?? null) === worktreeId;

	const activeStreams =
		status?.streams?.filter((s: any) => s.status === 'active' && inTree(s.worktreeId)) ?? [];

	if (activeStreams.length > 0) {
		const hasProcessing = activeStreams.some((s: any) =>
			!s.isWaitingInput && !appState.sessionStates[s.chatSessionId]?.isWaitingInput
		);
		return hasProcessing ? 'bg-emerald-500' : 'bg-amber-500';
	}

	const currentSessionId = sessionState.currentSession?.id;
	for (const [sessionId, unreadProjectId] of appState.unreadSessions.entries()) {
		if (unreadProjectId !== projectId || sessionId === currentSessionId) continue;
		if (inTree(sessionWorktreeId(sessionId, status))) return 'bg-blue-500';
	}

	return 'bg-slate-500/30';
}


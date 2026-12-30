/**
 * Background Tasks Store
 *
 * The popover listing the commands and agents the engine runs in the
 * background for the chat on screen. Which tasks exist comes from presence
 * (getSessionBackgroundTasks); this holds whether the popover is open, what it
 * hangs off, and which task it should open on, plus the two requests it makes.
 */

import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import type { TrackedBackgroundTask } from '$shared/types/unified';

export const backgroundTasksUi = $state<{
	open: boolean;
	anchor: HTMLElement | null;
	/** The task to open on (its output shown), e.g. from a tool's badge. */
	focusTaskId: string | null;
}>({
	open: false,
	anchor: null,
	focusTaskId: null
});

/**
 * The clock the status row and the list both read, ticked by the row while
 * anything runs. One clock, so they agree on what is worth showing: with its
 * own, the list was still at an older moment when it opened, found nothing to
 * show and closed again at once.
 */
export const taskClock = $state<{ now: number }>({ now: Date.now() });

export function openBackgroundTasks(anchor: HTMLElement, focusTaskId: string | null = null) {
	backgroundTasksUi.anchor = anchor;
	backgroundTasksUi.focusTaskId = focusTaskId;
	backgroundTasksUi.open = true;
}

export function closeBackgroundTasks() {
	backgroundTasksUi.open = false;
	backgroundTasksUi.focusTaskId = null;
}

export type BackgroundOutputRead =
	| { output: string; truncated: boolean; version: string }
	| { unchanged: true }
	| null;

/** Read a task's output; with the version on screen, an unchanged one answers `unchanged`. */
export async function readBackgroundOutput(chatSessionId: string, taskId: string, version?: string): Promise<BackgroundOutputRead> {
	try {
		return await ws.http('chat:background-output', { chatSessionId, taskId, ...(version && { version }) });
	} catch (error) {
		debug.warn('chat', 'Reading background task output failed:', error);
		return null;
	}
}

export async function stopBackgroundTask(chatSessionId: string, taskId: string): Promise<boolean> {
	try {
		const { stopped } = await ws.http('chat:background-stop', { chatSessionId, taskId });
		return stopped;
	} catch (error) {
		debug.warn('chat', 'Stopping background task failed:', error);
		return false;
	}
}

/** Move a command or agent the turn waits on to the background. */
export async function moveToBackground(chatSessionId: string, taskId: string): Promise<boolean> {
	try {
		const { moved } = await ws.http('chat:background-move', { chatSessionId, taskId });
		return moved;
	} catch (error) {
		debug.warn('chat', 'Moving a task to the background failed:', error);
		return false;
	}
}

const SEEN_KEY = 'clopen-seen-failed-tasks';

function loadSeen(): string[] {
	try {
		const stored: unknown = JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? '[]');
		return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
	} catch {
		return [];
	}
}

/** Failed tasks the user has looked at on this device; the status row stops pointing at them. */
export const seenFailures = $state<{ ids: string[] }>({ ids: loadSeen() });

export function markFailuresSeen(ids: string[]) {
	const fresh = ids.filter((id) => !seenFailures.ids.includes(id));
	if (fresh.length === 0) return;
	seenFailures.ids = [...seenFailures.ids, ...fresh].slice(-100);
	try {
		sessionStorage.setItem(SEEN_KEY, JSON.stringify(seenFailures.ids));
	} catch { /* storage unavailable: remembered until reload */ }
}

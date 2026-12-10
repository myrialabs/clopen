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

/**
 * How long a command the turn waits on must run before it is shown. Most
 * finish in a fraction of a second; showing each would flash the indicator
 * from "thinking" to the command and back.
 */
export const FOREGROUND_SHOW_AFTER_MS = 2_000;

/** When this device first saw each foreground task — its own clock, so server skew cannot matter. */
const firstSeen = new Map<string, number>();

/**
 * The tasks worth showing: everything, except a command the turn waits on that
 * has not yet run long enough to be worth naming.
 *
 * `now` is the caller's ticking clock — passed so the list is worked out again
 * as it ticks — but both moments are read from the real clock: a clock that
 * was stopped while nothing ran is stale, and taking a first sighting from it
 * made a command count as long-running the moment the clock caught up.
 */
export function visibleBackgroundTasks<T extends TrackedBackgroundTask>(tasks: T[], now: number): T[] {
	void now;
	const current = Date.now();
	if (firstSeen.size > 500) firstSeen.clear();
	return tasks.filter((task) => {
		if (task.origin !== 'foreground') return true;
		let seen = firstSeen.get(task.id);
		if (seen === undefined) {
			seen = current;
			firstSeen.set(task.id, seen);
		}
		return current - seen >= FOREGROUND_SHOW_AFTER_MS;
	});
}

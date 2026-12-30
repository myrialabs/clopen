/**
 * Which of a chat's running work is worth showing, and how it is grouped.
 * Times are the server's (see toServerTime), like the tasks' own.
 */

import type { TrackedBackgroundTask } from '$shared/types/unified';

/**
 * How long a command or agent the turn waits on must run before it is shown.
 * Waiting on one is the normal course of a turn; only a long wait is news.
 */
export const FOREGROUND_SHOW_AFTER_MS = 10_000;

/** The same for work in the background, so what ends at once never flashes by. */
export const BACKGROUND_SHOW_AFTER_MS = 3_000;

/** A clock difference this much above the last one is a changed clock, not a slow message. */
const CLOCK_CHANGED_MS = 30_000;

/**
 * The device's clock offset after one more sample. A sample is the real offset
 * plus the time the message travelled, so the smallest is the closest.
 */
export function nextClockOffset(previous: number | null, sample: number): number {
	if (!Number.isFinite(sample)) return previous ?? 0;
	if (previous === null || sample < previous || sample - previous > CLOCK_CHANGED_MS) return sample;
	return previous;
}

const isForeground = (task: TrackedBackgroundTask) => task.origin === 'foreground';

/**
 * The tasks worth showing: what runs, or ran, long enough — an engine may run
 * every quick command as a background task. A detached process that failed
 * always shows: a server that could not start is over in an instant. A call just moved to the background is listed as both for a moment;
 * the background task stands for it.
 */
export function visibleBackgroundTasks<T extends TrackedBackgroundTask>(tasks: T[], serverNow: number): T[] {
	const inBackground = new Set(tasks.filter((t) => !isForeground(t) && t.toolUseId).map((t) => t.toolUseId));
	return tasks.filter((task) => {
		if (isForeground(task) && inBackground.has(task.toolUseId)) return false;
		if (task.status === 'failed' && task.origin === 'kept') return true;
		const showAfter = isForeground(task) ? FOREGROUND_SHOW_AFTER_MS : BACKGROUND_SHOW_AFTER_MS;
		const until = task.endedAt ? Date.parse(task.endedAt) : serverNow;
		return until - Date.parse(task.startedAt) >= showAfter;
	});
}

export interface TaskGroup<T> {
	id: 'turn' | 'background' | 'other-chats';
	label: string;
	tasks: T[];
}

/** The list in the order the popover shows it, empty groups left out. */
export function groupBackgroundTasks<T extends TrackedBackgroundTask>(tasks: T[]): TaskGroup<T>[] {
	const groups: TaskGroup<T>[] = [
		{ id: 'turn', label: 'In this turn', tasks: tasks.filter((t) => isForeground(t) && !t.fromOtherChat) },
		{ id: 'background', label: 'Background', tasks: tasks.filter((t) => !isForeground(t) && !t.fromOtherChat) },
		{ id: 'other-chats', label: 'Other chats', tasks: tasks.filter((t) => t.fromOtherChat) }
	];
	return groups.filter((group) => group.tasks.length > 0);
}

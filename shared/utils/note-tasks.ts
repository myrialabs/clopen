/**
 * What a task's column, priority and due date are called, in one place for the
 * board, the menus and what the model is told.
 */

import type { NoteColumn, NoteColumnColor, NotePriority, NoteStatus } from '$shared/types/database/schema';

/** The stages a column can stand for, in the order work goes through them. */
export const COLUMN_KINDS: { id: NoteStatus; label: string; hint: string }[] = [
	{ id: 'todo', label: 'Not started', hint: 'Nobody has worked on it yet' },
	{ id: 'doing', label: 'In progress', hint: 'Being worked on' },
	{ id: 'review', label: 'In review', hint: 'Made, but still to be checked' },
	{ id: 'waiting', label: 'On hold', hint: 'Paused until something else happens' },
	{ id: 'done', label: 'Finished', hint: 'Crossed out and never overdue' },
	{ id: 'cancelled', label: 'Cancelled', hint: 'Closed without being done' }
];

/** Nothing is left to do: no longer counted as open, and never overdue. */
export function isClosed(status: NoteStatus | null): boolean {
	return status === 'done' || status === 'cancelled';
}

export const COLUMN_COLORS: NoteColumnColor[] = ['slate', 'blue', 'cyan', 'emerald', 'amber', 'orange', 'red', 'pink', 'violet'];

/** The board every project starts with. */
export const DEFAULT_COLUMNS: { name: string; kind: NoteStatus; color: NoteColumnColor }[] = [
	{ name: 'To do', kind: 'todo', color: 'slate' },
	{ name: 'Doing', kind: 'doing', color: 'blue' },
	{ name: 'Done', kind: 'done', color: 'emerald' }
];

/** The first column of a kind — where a task goes when only the kind is known. */
export function firstOfKind<T extends Pick<NoteColumn, 'kind'>>(columns: T[], kind: NoteStatus): T | null {
	return columns.find((column) => column.kind === kind) ?? null;
}

/** What to try, in order, on a board with no column of a kind. Open work never ends up closed, nor the other way round. */
const NEXT_BEST: Record<NoteStatus, NoteStatus[]> = {
	todo: [],
	doing: ['todo'],
	review: ['doing', 'todo'],
	waiting: ['doing', 'todo'],
	done: [],
	cancelled: ['done']
};

/**
 * The column that comes closest to a status on another board. Every board can
 * start and finish a task; the stages in between are up to its owner.
 */
export function closestColumn<T extends Pick<NoteColumn, 'kind'>>(columns: T[], status: NoteStatus): T | null {
	for (const kind of [status, ...NEXT_BEST[status]]) {
		const column = firstOfKind(columns, kind);
		if (column) return column;
	}
	return columns[0] ?? null;
}

/**
 * Why a board can't lose what this column is, or null when it can. `kind` is
 * what the column is about to become; null when it is about to be deleted.
 */
export function columnChangeProblem(columns: Pick<NoteColumn, 'id' | 'kind'>[], id: string, kind: NoteStatus | null): string | null {
	const column = columns.find((entry) => entry.id === id);
	if (!column || column.kind === kind || (column.kind !== 'todo' && column.kind !== 'done')) return null;
	if (columns.some((entry) => entry.id !== id && entry.kind === column.kind)) return null;
	return column.kind === 'todo'
		? 'The board needs at least one column for tasks that are not started'
		: 'The board needs at least one column for finished tasks';
}

/** Most urgent first, the way a menu lists them. */
export const NOTE_PRIORITIES: NotePriority[] = [3, 2, 1, 0];
export const PRIORITY_LABELS: Record<NotePriority, string> = { 0: 'No priority', 1: 'Low', 2: 'Medium', 3: 'High' };

/** A moment as the calendar day it is where the user is, `YYYY-MM-DD`. */
export function localDay(date: Date = new Date()): string {
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Days from `today` to `due`; negative once it has passed. */
export function daysUntil(due: string, today: string = localDay()): number {
	// Both parse as UTC midnight, so no daylight-saving hour can creep in.
	return Math.round((Date.parse(due) - Date.parse(today)) / 86_400_000);
}

/** A due date the way it is said: "Today", "Tomorrow", "Jan 12", with the year when it is another one. */
export function dueLabel(due: string, today: string = localDay()): string {
	const days = daysUntil(due, today);
	if (days === 0) return 'Today';
	if (days === 1) return 'Tomorrow';
	if (days === -1) return 'Yesterday';
	return new Date(due).toLocaleDateString('en-US', {
		month: 'short',
		day: 'numeric',
		timeZone: 'UTC',
		...(due.slice(0, 4) !== today.slice(0, 4) && { year: 'numeric' })
	});
}

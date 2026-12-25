/**
 * What can be done to notes and tasks, as the menu rows for it.
 *
 * One builder for a row's ⋯, a right-click, the editor and a selection of
 * many, so an action is never offered in one of them and missing in another.
 */

import type { NoteCollection, NoteColumn, NoteColumnColor, NoteStatus, NoteWithImages } from '$shared/types/database/schema';
import type { IconName } from '$shared/types/ui/icons';
import type { RowActionEntry } from '$frontend/stores/ui/row-menu.svelte';
import { dropTarget } from '$shared/utils/note-order';
import { columnChangeProblem, firstOfKind, isClosed, NOTE_PRIORITIES, PRIORITY_LABELS } from '$shared/utils/note-tasks';
import { debug } from '$shared/utils/logger';
import { CHAT_STATES, chatTitle, openNoteChat } from './note-chats';
import { mentionNotesInChat } from '$frontend/services/chat/mentions';
import { addNotification, showError } from '$frontend/stores/ui/notification.svelte';
import { closeNotesDialog } from '$frontend/stores/ui/quick-panels.svelte';
import {
	duplicateNote,
	exitSelection,
	flushNoteSave,
	matchingTasks,
	moveCollection,
	moveColumn,
	moveNotes,
	noteTitle,
	notesOf,
	notesState,
	requestDeleteNotes,
	setNoteDetails,
	startSelection,
	tasksOf
} from '$frontend/stores/features/notes.svelte';

export const STATUS_ICONS: Record<NoteStatus, IconName> = {
	todo: 'lucide:circle',
	doing: 'lucide:circle-dot',
	review: 'lucide:scan-eye',
	waiting: 'lucide:circle-pause',
	done: 'lucide:circle-check',
	cancelled: 'lucide:circle-slash'
};

export const COLUMN_TONES: Record<NoteColumnColor, string> = {
	slate: 'text-slate-400',
	blue: 'text-blue-500',
	cyan: 'text-cyan-500',
	emerald: 'text-emerald-500',
	amber: 'text-amber-500',
	orange: 'text-orange-500',
	red: 'text-red-500',
	pink: 'text-pink-500',
	violet: 'text-violet-500'
};

export const COLUMN_DOTS: Record<NoteColumnColor, string> = {
	slate: 'bg-slate-400',
	blue: 'bg-blue-500',
	cyan: 'bg-cyan-500',
	emerald: 'bg-emerald-500',
	amber: 'bg-amber-500',
	orange: 'bg-orange-500',
	red: 'bg-red-500',
	pink: 'bg-pink-500',
	violet: 'bg-violet-500'
};

export const PRIORITY_TONES = {
	0: 'text-slate-400',
	1: 'text-sky-500',
	2: 'text-amber-500',
	3: 'text-red-500'
} as const;

/** Run something the user asked for, and say so when it did not work. */
export async function attempt(action: () => Promise<unknown>, failure: string): Promise<void> {
	try {
		await action();
	} catch (error) {
		debug.error('notes', `${failure}:`, error);
		showError(failure, error instanceof Error ? error.message : String(error));
	}
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** A note that changes tabs disappears from where the user is looking; say where it went. */
function told(title: string, message: string): void {
	addNotification({ type: 'success', title, message, duration: 3000 });
}

/**
 * Put notes in the open chat's message box. That sends nothing yet, so it moves
 * nothing either: the server moves a task when the message goes out
 * (backend/notes/chats.ts).
 */
export async function sendToChat(notes: NoteWithImages[]): Promise<void> {
	// The server reads the note from the database, so the last words go first.
	await flushNoteSave();
	if (!(await mentionNotesInChat(notes.map((n) => n.id)))) return;
	exitSelection();
	closeNotesDialog();
}

/** Put notes in a board column; null takes them off the board, as plain notes. */
export async function setColumn(notes: NoteWithImages[], column: NoteColumn | null): Promise<void> {
	const converting = notes.filter((n) => (n.status === null) !== (column === null)).length;
	await attempt(async () => {
		await moveNotes({ ids: notes.map((n) => n.id), columnId: column?.id ?? null });
		exitSelection();
		if (converting === 0) return;
		if (column) told(`${count(converting, 'note')} turned into ${converting === 1 ? 'a task' : 'tasks'}`, `In the Tasks tab, under ${column.name}`);
		else told(`${count(converting, 'task')} turned into ${converting === 1 ? 'a note' : 'notes'}`, 'In the Notes tab');
	}, 'Could not change the status');
}

/** Finish a task, or start a closed one over. */
export async function toggleDone(task: NoteWithImages): Promise<void> {
	const column = firstOfKind(notesState.columns, isClosed(task.status) ? 'todo' : 'done');
	if (column) await setColumn([task], column);
}

/** The column a task is moved on to with one click, when its column names one. */
export function nextColumn(task: NoteWithImages): NoteColumn | null {
	const next = notesState.columns.find((c) => c.id === task.column_id)?.next_to;
	return notesState.columns.find((c) => c.id === next) ?? null;
}

const columnRow = (id: string, column: NoteColumn, run: () => void): RowActionEntry => ({
	id: `${id}:${column.id}`, label: column.name, icon: STATUS_ICONS[column.kind], run
});

async function moveTo(notes: NoteWithImages[], collection: NoteCollection): Promise<void> {
	await attempt(async () => {
		await moveNotes({ ids: notes.map((n) => n.id), collectionId: collection.id });
		exitSelection();
		if (collection.scope !== notesState.scope) {
			told(`Moved to ${collection.name}`, collection.scope === 'global' ? 'In the Global notes' : 'In this project’s notes');
		}
	}, 'Could not move');
}

/** Where notes can go: this scope's collections, then the other one's. */
function destinations(notes: NoteWithImages[]): RowActionEntry[] {
	const from = new Set(notes.map((n) => n.collection_id));
	const rows = (collections: NoteCollection[]): RowActionEntry[] =>
		collections
			.filter((c) => from.size > 1 || !from.has(c.id))
			.map((c) => ({ id: `to:${c.id}`, label: c.name, icon: 'lucide:folder', run: () => void moveTo(notes, c) }));
	const project = notesState.scope === 'project' ? notesState.collections : notesState.otherCollections;
	const global = notesState.scope === 'global' ? notesState.collections : notesState.otherCollections;
	const sections = [
		{ heading: 'This project', rows: rows(project) },
		{ heading: 'Global', rows: rows(global) }
	];
	if (notesState.scope === 'global') sections.reverse();
	return [
		...sections.filter((s) => s.rows.length > 0).flatMap((s) => [{ heading: s.heading }, ...s.rows]),
		{ separator: true },
		{
			id: 'to:new', label: 'New collection…', icon: 'lucide:folder-plus',
			run: () => {
				notesState.newCollection = { noteIds: notes.map((n) => n.id) };
				exitSelection();
			}
		}
	];
}

function stepAction(id: string, order: string[], direction: 'up' | 'down', go: (beforeId: string | null) => void, sideways = false): RowActionEntry[] {
	const neighbour = order[order.indexOf(id) + (direction === 'up' ? -1 : 1)];
	if (!neighbour) return [];
	return [{
		id: `step:${direction}`,
		label: sideways ? (direction === 'up' ? 'Move left' : 'Move right') : direction === 'up' ? 'Move up' : 'Move down',
		icon: sideways ? (direction === 'up' ? 'lucide:arrow-left' : 'lucide:arrow-right') : direction === 'up' ? 'lucide:arrow-up' : 'lucide:arrow-down',
		menuOnly: true,
		run: () => go(dropTarget(order, neighbour, direction === 'down', [id]))
	}];
}

/** The menu for one note or task, or for several picked together. */
export function noteActions(notes: NoteWithImages[]): RowActionEntry[] {
	if (notes.length === 0) return [];
	const ids = notes.map((n) => n.id);
	const single = notes.length === 1 ? notes[0] : null;
	// A selection lives in one tab, so it is all notes or all tasks.
	const areTasks = notes[0].status !== null;
	const allPinned = notes.every((n) => n.pinned);
	const entries: RowActionEntry[] = [
		{ id: 'send', label: 'Send to chat', icon: 'lucide:message-square-plus', menuOnly: true, run: () => void sendToChat(notes) },
		...(single && single.chats.length > 0
			? [{
					id: 'chats', label: 'Go to chat', icon: 'lucide:messages-square', menuOnly: true, run: () => {},
					children: single.chats.map((chat) => ({
						id: `chat:${chat.session_id}`, label: chatTitle(chat), icon: CHAT_STATES[chat.state].icon, run: () => void openNoteChat(chat)
					}))
				} satisfies RowActionEntry]
			: []),
		{ separator: true }
	];

	if (areTasks) {
		entries.push(
			{
				id: 'status', label: 'Move to column', icon: 'lucide:square-kanban', menuOnly: true, run: () => {},
				children: notesState.columns
					.filter((column) => single?.column_id !== column.id)
					.map((column) => columnRow('status', column, () => void setColumn(notes, column)))
			},
			{
				id: 'priority', label: 'Priority', icon: 'lucide:flag', menuOnly: true, run: () => {},
				children: NOTE_PRIORITIES.filter((priority) => single?.priority !== priority).map((priority) => ({
					id: `priority:${priority}`, label: PRIORITY_LABELS[priority], icon: priority ? 'lucide:flag' : 'lucide:flag-off',
					run: () => void attempt(() => setNoteDetails(ids, { priority }), 'Could not set the priority')
				}))
			}
		);
	}
	entries.push({ id: 'move', label: 'Move to collection', icon: 'lucide:folder-input', menuOnly: true, run: () => {}, children: destinations(notes) }, {
		id: 'pin', label: allPinned ? 'Unpin' : 'Pin to top', icon: allPinned ? 'lucide:pin-off' : 'lucide:pin', menuOnly: true,
		run: () => void attempt(() => setNoteDetails(ids, { pinned: !allPinned }), 'Could not pin')
	});
	entries.push(
		areTasks
			? { id: 'convert', label: 'Convert to note', icon: 'lucide:sticky-note', menuOnly: true, run: () => void setColumn(notes, null) }
			: { id: 'convert', label: 'Convert to task', icon: 'lucide:square-check', menuOnly: true, run: () => void setColumn(notes, firstOfKind(notesState.columns, 'todo')) }
	);

	if (single) {
		// Pinned items stay on top, so a step only makes sense among its own kind.
		const order = (single.column_id ? tasksOf(single.column_id) : notesOf(single.collection_id))
			.filter((n) => n.pinned === single.pinned)
			.map((n) => n.id);
		const go = (beforeId: string | null) => void attempt(() => moveNotes({ ids, beforeId }), 'Could not move');
		entries.push(
			{ separator: true },
			...stepAction(single.id, order, 'up', go),
			...stepAction(single.id, order, 'down', go),
			{ id: 'duplicate', label: 'Duplicate', icon: 'lucide:copy-plus', menuOnly: true, run: () => void attempt(() => duplicateNote(single.id), 'Could not duplicate') },
			{ id: 'select', label: 'Select', icon: 'lucide:list-checks', menuOnly: true, run: () => startSelection(single.id) }
		);
	}
	entries.push(
		{ separator: true },
		{ id: 'delete', label: single ? 'Delete' : `Delete ${notes.length}`, icon: 'lucide:trash-2', danger: true, tone: 'red', menuOnly: true, run: () => requestDeleteNotes(ids) }
	);
	return entries;
}

export function menuTitle(notes: NoteWithImages[]): string {
	return notes.length === 1 ? noteTitle(notes[0]) : `${notes.length} selected`;
}

/** The menu for a collection's header row. */
export function collectionActions(
	collection: NoteCollection,
	on: { add: () => void; rename: () => void; remove: () => void }
): RowActionEntry[] {
	const notes = notesOf(collection.id);
	const order = notesState.collections.map((c) => c.id);
	const go = (beforeId: string | null) => void attempt(() => moveCollection(collection.id, beforeId), 'Could not move the collection');
	return [
		...(notes.length > 0
			? [{
					id: 'convert', label: 'Convert all to tasks', icon: 'lucide:square-kanban', menuOnly: true, run: () => {},
					children: notesState.columns.map((column) => columnRow('convert', column, () => void setColumn(notes, column)))
				} satisfies RowActionEntry]
			: []),
		{ id: 'rename', label: 'Rename', icon: 'lucide:pencil', menuOnly: true, run: on.rename },
		...stepAction(collection.id, order, 'up', go),
		...stepAction(collection.id, order, 'down', go),
		{ separator: true },
		{ id: 'delete', label: 'Delete collection', icon: 'lucide:trash-2', danger: true, tone: 'red', menuOnly: true, run: on.remove },
		{ id: 'add', label: 'New note', icon: 'lucide:plus', primary: true, run: on.add }
	];
}

/** The menu for a board column's header. */
export function columnActions(
	column: NoteColumn,
	on: { edit: () => void; clear: () => void; remove: () => void }
): RowActionEntry[] {
	const order = notesState.columns.map((c) => c.id);
	const go = (beforeId: string | null) => void attempt(() => moveColumn(column.id, beforeId), 'Could not move the column');
	const needed = columnChangeProblem(notesState.columns, column.id, null);
	const tasks = matchingTasks(column.id).length;
	return [
		{ id: 'edit', label: 'Edit column', icon: 'lucide:pencil', menuOnly: true, run: on.edit },
		...stepAction(column.id, order, 'up', go, true),
		...stepAction(column.id, order, 'down', go, true),
		{ separator: true },
		...(isClosed(column.kind) && tasks > 0
			? [{ id: 'clear', label: `Delete ${count(tasks, `${column.kind === 'done' ? 'finished' : 'cancelled'} task`)}`, icon: 'lucide:eraser', danger: true, menuOnly: true, run: on.clear } satisfies RowActionEntry]
			: []),
		{
			id: 'delete', label: 'Delete column', icon: 'lucide:trash-2', danger: true, tone: 'red', menuOnly: true, run: on.remove,
			disabled: needed !== null, title: needed ?? undefined, hint: needed ? 'needed' : undefined
		}
	];
}

/** Where tasks go from a column, in few words; empty when nothing is set. */
export function columnRules(column: NoteColumn): string {
	const name = (id: string | null) => notesState.columns.find((c) => c.id === id)?.name;
	const sent = name(column.sent_to);
	const next = name(column.next_to);
	return [sent && `Sent to chat → ${sent}`, next && `Next → ${next}`].filter(Boolean).join(' · ');
}

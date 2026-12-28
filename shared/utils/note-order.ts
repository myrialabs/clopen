/**
 * Where notes and tasks sit in their lists.
 *
 * A plain note is listed in its collection; a task is listed in its board
 * column, across every collection of the same scope. The page applies a move at
 * once and the server applies it for good, so both run the rules in this file —
 * otherwise a card would jump when the server's answer arrived.
 */

import type { NoteColumn, NoteStatus } from '$shared/types/database/schema';
import { closestColumn } from './note-tasks';

export interface OrderedNote {
	id: string;
	collection_id: string;
	status: NoteStatus | null;
	column_id: string | null;
	pinned: number;
	position: number;
	updated_at: string;
}

export interface NoteMove {
	/** In the order they should end up in. */
	ids: string[];
	/** Omit to leave each note in the collection it is in. */
	collectionId?: string;
	/** A column makes it a task, null a plain note; omit to leave it as it is. */
	columnId?: string | null;
	/**
	 * The item to land in front of; null for the end of the list. Omitted, an
	 * item that changes lists goes on top and one that does not stays put.
	 */
	beforeId?: string | null;
}

export interface NotePlacement {
	collection_id: string;
	status: NoteStatus | null;
	column_id: string | null;
	position: number;
}

/** What `planMove` has to know about the boards involved. */
export interface NoteBoards {
	/** Names the scope of a collection. */
	scopeOf: (collectionId: string) => string;
	/** The columns of a scope, in order. */
	columnsOf: (scope: string) => Pick<NoteColumn, 'id' | 'kind'>[];
}

/** Pinned first, then the order the user gave. */
export function compareNotes(a: OrderedNote, b: OrderedNote): number {
	return b.pinned - a.pinned || a.position - b.position || b.updated_at.localeCompare(a.updated_at);
}

/** Put `moved` in front of `beforeId` in `list`; at the end for null or an id that is not there. */
export function insertBefore(list: string[], moved: string[], beforeId: string | null): string[] {
	const moving = new Set(moved);
	const rest = list.filter((id) => !moving.has(id));
	const index = beforeId === null ? -1 : rest.indexOf(beforeId);
	return index === -1 ? [...rest, ...moved] : [...rest.slice(0, index), ...moved, ...rest.slice(index)];
}

/**
 * The `beforeId` for a drop on `targetId`'s upper or lower half.
 *
 * `list` is the whole list, not what a search left on screen: dropping below
 * the last match must land right after it, not at the end of everything.
 */
export function dropTarget(list: string[], targetId: string, below: boolean, moved: string[]): string | null {
	const moving = new Set(moved);
	const start = list.indexOf(targetId);
	if (start === -1) return null;
	for (let i = below ? start + 1 : start; i < list.length; i++) {
		if (!moving.has(list[i])) return list[i];
	}
	return null;
}

/**
 * Every note whose place changes, and its new place.
 *
 * A column belongs to one scope. A task that leaves its scope, or is sent to a
 * column of another one, lands in the closest column of the board it is on.
 */
export function planMove(notes: OrderedNote[], move: NoteMove, boards: NoteBoards): Map<string, NotePlacement> {
	const listOf = (place: { collection_id: string; column_id: string | null }) =>
		place.column_id ? `column:${place.column_id}` : `collection:${place.collection_id}`;

	/** The column a note ends up in, and what that makes it. */
	const settle = (note: OrderedNote, collectionId: string): Pick<NotePlacement, 'column_id' | 'status'> => {
		const wanted = move.columnId === undefined ? note.column_id : move.columnId;
		if (wanted === null) return { column_id: null, status: null };
		const columns = boards.columnsOf(boards.scopeOf(collectionId));
		const column = columns.find((entry) => entry.id === wanted) ?? closestColumn(columns, note.status ?? 'todo');
		return column ? { column_id: column.id, status: column.kind } : { column_id: note.column_id, status: note.status };
	};

	const byId = new Map(notes.map((note) => [note.id, note]));
	const target = new Map<string, OrderedNote>();
	const arriving = new Map<string, string[]>();
	for (const id of new Set(move.ids)) {
		const note = byId.get(id);
		if (!note) continue;
		const collectionId = move.collectionId ?? note.collection_id;
		const next = { ...note, collection_id: collectionId, ...settle(note, collectionId) };
		target.set(id, next);
		const list = listOf(next);
		if (move.beforeId === undefined && list === listOf(note)) continue;
		arriving.set(list, [...(arriving.get(list) ?? []), id]);
	}

	const plan = new Map<string, NotePlacement>();
	const place = (note: OrderedNote, position: number) => {
		const before = byId.get(note.id)!;
		if (before.collection_id === note.collection_id && before.column_id === note.column_id && before.status === note.status && before.position === position) return;
		plan.set(note.id, { collection_id: note.collection_id, status: note.status, column_id: note.column_id, position });
	};

	for (const note of target.values()) place(note, note.position);
	for (const [list, ids] of arriving) {
		const members = notes
			.filter((note) => !target.has(note.id) || !ids.includes(note.id))
			.map((note) => target.get(note.id) ?? note)
			.filter((note) => listOf(note) === list)
			.sort(compareNotes)
			.map((note) => note.id);
		const order = insertBefore(members, ids, move.beforeId === undefined ? (members[0] ?? null) : move.beforeId);
		order.forEach((id, index) => place(target.get(id) ?? byId.get(id)!, index));
	}
	return plan;
}

/**
 * Dragging notes, tasks, collections and board columns.
 *
 * A list handles the drag for all its rows: it finds the row under the pointer
 * by `data-note-id` and shows a line on the side the item would land. The
 * sidebar and the board share this, so a drop means the same in both.
 *
 * Touchscreens have no native drag; there the ⋯ menu moves things.
 */

import type { NoteWithImages } from '$shared/types/database/schema';
import { dropTarget, type NoteMove } from '$shared/utils/note-order';
import { moveCollection, moveColumn, moveNotes, notesState, noteTitle, selectedNotes } from '$frontend/stores/features/notes.svelte';
import { attempt } from '$frontend/services/notes/note-actions';

interface NoteDrag {
	kind: 'note' | 'collection' | 'column' | null;
	ids: string[];
	/** The list under the pointer. */
	list: string | null;
	/** The row under the pointer; null over the rest of the list. */
	overId: string | null;
	/** Past the middle of what is under the pointer — its lower half, or a column's right half. */
	below: boolean;
}

export const noteDrag = $state<NoteDrag>({ kind: null, ids: [], list: null, overId: null, below: false });

export function endDrag(): void {
	noteDrag.kind = null;
	noteDrag.ids = [];
	leaveList();
}

function leaveList(): void {
	noteDrag.list = null;
	noteDrag.overId = null;
}

function begin(event: DragEvent, kind: 'note' | 'collection' | 'column', ids: string[], label: string): void {
	event.stopPropagation();
	// A column and a collection are held by their header, but it is all of it that moves.
	const whole = (event.currentTarget as Element).closest('[data-drag-whole]');
	if (whole && event.dataTransfer) {
		const rect = whole.getBoundingClientRect();
		event.dataTransfer.setDragImage(whole, event.clientX - rect.left, event.clientY - rect.top);
	}
	// After the browser has taken its picture, or it would show the item faded.
	setTimeout(() => {
		noteDrag.kind = kind;
		noteDrag.ids = ids;
	});
	// Firefox starts no drag without data.
	event.dataTransfer?.setData('text/plain', label);
	if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

/** Dragging one of a selection drags the whole selection. */
export function startNoteDrag(event: DragEvent, note: NoteWithImages): void {
	const together = notesState.selecting && notesState.selectedIds.includes(note.id);
	begin(event, 'note', together ? selectedNotes().map((n) => n.id) : [note.id], noteTitle(note));
}

export function startCollectionDrag(event: DragEvent, id: string, name: string): void {
	begin(event, 'collection', [id], name);
}

export function startColumnDrag(event: DragEvent, id: string, name: string): void {
	begin(event, 'column', [id], name);
}

const isBelow = (event: DragEvent, element: Element) => {
	const rect = element.getBoundingClientRect();
	return event.clientY > rect.top + rect.height / 2;
};

export function dragOverList(event: DragEvent, list: string): void {
	if (!noteDrag.kind) return;
	event.preventDefault();
	if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
	noteDrag.list = list;
	if (noteDrag.kind !== 'note') {
		noteDrag.overId = null;
		const target = event.currentTarget as Element;
		const rect = target.getBoundingClientRect();
		noteDrag.below = noteDrag.kind === 'column' ? event.clientX > rect.left + rect.width / 2 : isBelow(event, target);
		return;
	}
	const row = (event.target as Element).closest<HTMLElement>('[data-note-id]');
	noteDrag.overId = row?.dataset.noteId ?? null;
	if (row) noteDrag.below = isBelow(event, row);
}

export function dragLeaveList(event: DragEvent): void {
	const next = event.relatedTarget as Node | null;
	if (!next || !(event.currentTarget as Element).contains(next)) leaveList();
}

/**
 * Drop on a list. `order` is the whole list, search or not; `rest` is where a
 * drop beside the rows goes — null for the end, undefined for the top.
 */
export function dropNotes(event: DragEvent, to: Pick<NoteMove, 'collectionId' | 'columnId'>, order: string[], rest: null | undefined): void {
	if (noteDrag.kind !== 'note') return;
	event.preventDefault();
	const { ids, overId, below } = noteDrag;
	const beforeId = overId ? dropTarget(order, overId, below, ids) : rest;
	endDrag();
	void attempt(() => moveNotes({ ids: [...ids], ...to, beforeId }), 'Could not move');
}

export function dropCollection(event: DragEvent, targetId: string): void {
	if (noteDrag.kind !== 'collection') return;
	event.preventDefault();
	const [id] = noteDrag.ids;
	const below = noteDrag.below;
	endDrag();
	if (id === targetId) return;
	const beforeId = dropTarget(notesState.collections.map((c) => c.id), targetId, below, [id]);
	void attempt(() => moveCollection(id, beforeId), 'Could not move the collection');
}

export function dropColumn(event: DragEvent, targetId: string): void {
	if (noteDrag.kind !== 'column') return;
	event.preventDefault();
	const [id] = noteDrag.ids;
	const after = noteDrag.below;
	endDrag();
	if (id === targetId) return;
	const beforeId = dropTarget(notesState.columns.map((c) => c.id), targetId, after, [id]);
	void attempt(() => moveColumn(id, beforeId), 'Could not move the column');
}

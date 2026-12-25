/** Finding notes and tasks by their title, for Quick Search. */

import type { NoteScope } from '$shared/types/database/schema';
import { searchScore } from '$shared/utils/fuzzy';
import { noteHtmlToText } from '$shared/utils/note-content';
import { noteCollectionQueries, noteColumnQueries, noteQueries } from '../database/queries/note-queries';

const LIMIT = 8;

/** What a note is called: its title, else its first words. */
export function noteTitle(note: { title: string | null; content: string }): string {
	return note.title?.trim() || noteHtmlToText(note.content).slice(0, 80) || 'Untitled note';
}

export interface NoteHit {
	id: string;
	title: string;
	scope: NoteScope;
	collection: string;
	/** The board column of a task; null for a plain note. */
	column: string | null;
}

/** Notes of a project and the global ones, best match first. */
export function searchNotes(projectId: string | null, query: string): NoteHit[] {
	if (!query.trim()) return [];
	const collections = new Map(
		[...noteCollectionQueries.listByScope('project', projectId), ...noteCollectionQueries.listByScope('global')].map((c) => [c.id, c])
	);
	return noteQueries
		.listTitles([...collections.keys()])
		.map((note) => ({ note, title: noteTitle(note) }))
		.map((entry) => ({ ...entry, score: searchScore(query, [entry.title]) }))
		.filter((entry) => entry.score > 0)
		.sort((a, b) => b.score - a.score || b.note.updated_at.localeCompare(a.note.updated_at))
		.slice(0, LIMIT)
		.map(({ note, title }) => {
			const collection = collections.get(note.collection_id)!;
			const column = note.column_id ? noteColumnQueries.getById(note.column_id) : null;
			return { id: note.id, title, scope: collection.scope, collection: collection.name, column: column?.name ?? null };
		});
}

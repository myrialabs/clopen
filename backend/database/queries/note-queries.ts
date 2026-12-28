import { getDatabase } from '../index';
import type {
	Note,
	NoteChat,
	NoteCollection,
	NoteColumn,
	NoteColumnColor,
	NoteImage,
	NotePriority,
	NoteScope,
	NoteStatus,
	NoteWithImages
} from '$shared/types/database/schema';
import { insertBefore, planMove, type NoteMove, type OrderedNote } from '$shared/utils/note-order';
import { closestColumn, DEFAULT_COLUMNS } from '$shared/utils/note-tasks';

const MAX_CONTENT_LENGTH = 200_000;
const MAX_NAME_LENGTH = 120;

/** Name given to the collection created on demand for a scope that has none. */
export const DEFAULT_COLLECTION_NAME = 'General';

/** The order `compareNotes` gives: pinned first, then the user's own. */
const NOTE_ORDER = 'ORDER BY pinned DESC, position ASC, updated_at DESC';

function nowIso(): string {
	return new Date().toISOString();
}

/** Renumbering a list is many small updates; grouped, they are one write to disk. */
function inTransaction<T>(fn: () => T): T {
	const db = getDatabase();
	return db.transaction ? db.transaction(fn)() : fn();
}

function byNote<T extends { note_id: string }>(rows: T[]): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const group = groups.get(row.note_id);
		if (group) group.push(row);
		else groups.set(row.note_id, [row]);
	}
	return groups;
}

/**
 * Attach each note's images and chats, one round trip for each.
 *
 * Querying per note turns a collection list into 1 + N statements, which is what
 * a project with a few dozen notes pays on every panel open and every switch.
 */
function complete(notes: Note[]): NoteWithImages[] {
	if (notes.length === 0) return [];
	const db = getDatabase();
	const ids = notes.map((n) => n.id);
	const placeholders = ids.map(() => '?').join(', ');
	const images = db
		.prepare(`SELECT * FROM note_images WHERE note_id IN (${placeholders}) ORDER BY created_at ASC`)
		.all(...ids) as NoteImage[];
	const chats = db
		.prepare(
			`SELECT l.note_id, l.session_id, s.project_id, COALESCE(NULLIF(s.title, ''), s.head_title) AS title,
				COALESCE(l.ended, 'stopped') AS state, MAX(l.sent_at, COALESCE(l.ended_at, l.sent_at)) AS at
			 FROM note_chats l JOIN chat_sessions s ON s.id = l.session_id
			 WHERE l.note_id IN (${placeholders}) ORDER BY at DESC`
		)
		.all(...ids) as (NoteChat & { note_id: string })[];
	const imagesOf = byNote(images);
	const chatsOf = byNote(chats);
	return notes.map((note) => ({
		...note,
		images: imagesOf.get(note.id) ?? [],
		chats: (chatsOf.get(note.id) ?? []).map(({ note_id: _, ...chat }) => chat)
	}));
}

export const noteCollectionQueries = {
	/**
	 * Every collection in a scope.
	 *
	 * `projectId` is required for the `project` scope and ignored for `global`,
	 * matching the CHECK constraint on the table.
	 */
	listByScope(scope: NoteScope, projectId?: string | null): NoteCollection[] {
		const db = getDatabase();
		if (scope === 'global') {
			return db
				.prepare("SELECT * FROM note_collections WHERE scope = 'global' ORDER BY position ASC, name COLLATE NOCASE ASC")
				.all() as NoteCollection[];
		}
		if (!projectId) return [];
		return db
			.prepare(
				"SELECT * FROM note_collections WHERE scope = 'project' AND project_id = ? ORDER BY position ASC, name COLLATE NOCASE ASC"
			)
			.all(projectId) as NoteCollection[];
	},

	getById(id: string): NoteCollection | null {
		const db = getDatabase();
		return db.prepare('SELECT * FROM note_collections WHERE id = ?').get(id) as NoteCollection | null;
	},

	/** The collection a note lives in — the note's only source of permissions. */
	getForNote(noteId: string): NoteCollection | null {
		const db = getDatabase();
		return db
			.prepare(
				`SELECT c.* FROM note_collections c
				 JOIN notes n ON n.collection_id = c.id
				 WHERE n.id = ?`
			)
			.get(noteId) as NoteCollection | null;
	},

	create(params: {
		name: string;
		scope: NoteScope;
		projectId?: string | null;
		createdBy?: string | null;
	}): NoteCollection {
		const db = getDatabase();
		const id = crypto.randomUUID();
		const now = nowIso();
		const name = params.name.trim().slice(0, MAX_NAME_LENGTH) || DEFAULT_COLLECTION_NAME;
		// The table's CHECK rejects the mismatched pair; normalising here keeps a
		// stray projectId on a global collection from becoming a constraint error.
		const projectId = params.scope === 'project' ? (params.projectId ?? null) : null;
		const siblings = noteCollectionQueries.listByScope(params.scope, projectId);
		const position = siblings.length > 0 ? siblings[siblings.length - 1].position + 1 : 0;
		db.prepare(
			`INSERT INTO note_collections (id, name, scope, project_id, position, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
		).run(id, name, params.scope, projectId, position, params.createdBy ?? null, now, now);
		return {
			id,
			name,
			scope: params.scope,
			project_id: projectId,
			position,
			created_by: params.createdBy ?? null,
			created_at: now,
			updated_at: now
		};
	},

	/**
	 * The collection a new note should land in when the caller named none.
	 *
	 * Created on first use rather than seeded up front: a scope nobody has taken
	 * a note in should not carry an empty collection, and there is no migration
	 * that could have seeded one for a project created later.
	 */
	ensureDefault(scope: NoteScope, projectId: string | null, createdBy: string | null): NoteCollection {
		const existing = noteCollectionQueries.listByScope(scope, projectId);
		if (existing.length > 0) return existing[0];
		return noteCollectionQueries.create({
			name: DEFAULT_COLLECTION_NAME,
			scope,
			projectId,
			createdBy
		});
	},

	rename(id: string, name: string): NoteCollection | null {
		const db = getDatabase();
		const existing = noteCollectionQueries.getById(id);
		if (!existing) return null;
		const trimmed = name.trim().slice(0, MAX_NAME_LENGTH);
		if (!trimmed) return existing;
		const now = nowIso();
		db.prepare('UPDATE note_collections SET name = ?, updated_at = ? WHERE id = ?').run(trimmed, now, id);
		return { ...existing, name: trimmed, updated_at: now };
	},

	/** Put a collection in front of another of its scope; null for the end. */
	move(collection: NoteCollection, beforeId: string | null): void {
		const db = getDatabase();
		const order = insertBefore(
			noteCollectionQueries.listByScope(collection.scope, collection.project_id).map((c) => c.id),
			[collection.id],
			beforeId
		);
		inTransaction(() => {
			const update = db.prepare('UPDATE note_collections SET position = ? WHERE id = ?');
			order.forEach((id, index) => update.run(index, id));
		});
	},

	delete(id: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM note_collections WHERE id = ?').run(id);
	},

	/** Collection ids belonging to a project, for cleaning their files off disk. */
	idsByProject(projectId: string): string[] {
		const db = getDatabase();
		const rows = db
			.prepare("SELECT id FROM note_collections WHERE scope = 'project' AND project_id = ?")
			.all(projectId) as { id: string }[];
		return rows.map((r) => r.id);
	}
};

/** The scope a collection or a column is in. */
export type NotePlace = Pick<NoteCollection, 'scope' | 'project_id'>;

export const noteColumnQueries = {
	listByScope({ scope, project_id }: NotePlace): NoteColumn[] {
		return getDatabase()
			.prepare('SELECT * FROM note_columns WHERE scope = ? AND project_id IS ? ORDER BY position ASC, created_at ASC')
			.all(scope, project_id) as NoteColumn[];
	},

	getById(id: string): NoteColumn | null {
		return getDatabase().prepare('SELECT * FROM note_columns WHERE id = ?').get(id) as NoteColumn | null;
	},

	/**
	 * The columns of a board, ready to use: the first three are created when it
	 * has none, and tasks in no column of this board are put in the closest one.
	 */
	ensure(place: NotePlace): NoteColumn[] {
		const db = getDatabase();
		let columns = noteColumnQueries.listByScope(place);
		if (columns.length === 0) {
			inTransaction(() => {
				const [todo, doing, done] = DEFAULT_COLUMNS.map((column) => noteColumnQueries.create({ ...column, place }));
				noteColumnQueries.setRoutes(todo.id, { sentTo: doing.id, nextTo: null });
				noteColumnQueries.setRoutes(doing.id, { sentTo: null, nextTo: done.id });
			});
			columns = noteColumnQueries.listByScope(place);
		}
		const lost = db
			.prepare(
				`SELECT n.id, n.status FROM notes n
				 JOIN note_collections c ON c.id = n.collection_id
				 LEFT JOIN note_columns k ON k.id = n.column_id AND k.scope = c.scope AND k.project_id IS c.project_id
				 WHERE c.scope = ? AND c.project_id IS ? AND n.status IS NOT NULL AND k.id IS NULL`
			)
			.all(place.scope, place.project_id) as { id: string; status: NoteStatus }[];
		if (lost.length > 0) {
			inTransaction(() => {
				const update = db.prepare('UPDATE notes SET column_id = ?, status = ? WHERE id = ?');
				for (const { id, status } of lost) {
					const column = closestColumn(columns, status)!;
					update.run(column.id, column.kind, id);
				}
			});
		}
		return columns;
	},

	create(params: { place: NotePlace; name: string; kind: NoteStatus; color: NoteColumnColor }): NoteColumn {
		const id = crypto.randomUUID();
		const now = nowIso();
		const siblings = noteColumnQueries.listByScope(params.place);
		const position = siblings.length > 0 ? siblings[siblings.length - 1].position + 1 : 0;
		getDatabase()
			.prepare(
				`INSERT INTO note_columns (id, scope, project_id, name, kind, color, position, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(id, params.place.scope, params.place.project_id, columnName(params.name), params.kind, params.color, position, now, now);
		return noteColumnQueries.getById(id)!;
	},

	/** Where tasks go from this column: when sent to a chat, and when moved on. */
	setRoutes(id: string, routes: { sentTo: string | null; nextTo: string | null }): void {
		getDatabase().prepare('UPDATE note_columns SET sent_to = ?, next_to = ? WHERE id = ?').run(routes.sentTo, routes.nextTo, id);
	},

	/** Changing the kind changes what every task in the column is. */
	update(id: string, patch: { name: string; kind: NoteStatus; color: NoteColumnColor }): NoteColumn | null {
		const db = getDatabase();
		const now = nowIso();
		inTransaction(() => {
			db.prepare('UPDATE note_columns SET name = ?, kind = ?, color = ?, updated_at = ? WHERE id = ?').run(
				columnName(patch.name), patch.kind, patch.color, now, id
			);
			db.prepare(
				`UPDATE notes SET status = ?1, completed_at = CASE WHEN ?1 = 'done' THEN COALESCE(completed_at, ?2) ELSE NULL END
				 WHERE column_id = ?3 AND status IS NOT ?1`
			).run(patch.kind, now, id);
		});
		return noteColumnQueries.getById(id);
	},

	/** Put a column in front of another of its board; null for the end. */
	move(column: NoteColumn, beforeId: string | null): void {
		const order = insertBefore(noteColumnQueries.listByScope(column).map((c) => c.id), [column.id], beforeId);
		inTransaction(() => {
			const update = getDatabase().prepare('UPDATE note_columns SET position = ? WHERE id = ?');
			order.forEach((id, index) => update.run(index, id));
		});
	},

	/**
	 * Delete a column; its tasks go to `moveTo`, on top and in the order they
	 * had. Columns that sent tasks here send them there too — or nowhere, when
	 * that would be back to themselves.
	 */
	delete(id: string, moveTo: string | null): void {
		const db = getDatabase();
		inTransaction(() => {
			const ids = (db.prepare(`SELECT id FROM notes WHERE column_id = ? ${NOTE_ORDER}`).all(id) as { id: string }[]).map((n) => n.id);
			if (ids.length > 0) {
				if (!moveTo) throw new Error('Choose where the tasks in this column go');
				noteQueries.move({ ids, columnId: moveTo });
			}
			for (const route of ['sent_to', 'next_to']) {
				db.prepare(`UPDATE note_columns SET ${route} = CASE WHEN id = ?1 THEN NULL ELSE ?1 END WHERE ${route} = ?2`).run(moveTo, id);
			}
			db.prepare('DELETE FROM note_columns WHERE id = ?').run(id);
		});
	}
};

function columnName(name: string): string {
	return name.trim().slice(0, MAX_NAME_LENGTH) || 'Untitled';
}

export const noteQueries = {
	listByCollection(collectionId: string): NoteWithImages[] {
		const db = getDatabase();
		const notes = db
			.prepare(`SELECT * FROM notes WHERE collection_id = ? ${NOTE_ORDER}`)
			.all(collectionId) as Note[];
		return complete(notes);
	},

	/** Every note across a set of collections, grouped by the caller. */
	listByCollections(collectionIds: string[]): NoteWithImages[] {
		if (collectionIds.length === 0) return [];
		const db = getDatabase();
		const placeholders = collectionIds.map(() => '?').join(', ');
		const notes = db
			.prepare(`SELECT * FROM notes WHERE collection_id IN (${placeholders}) ${NOTE_ORDER}`)
			.all(...collectionIds) as Note[];
		return complete(notes);
	},

	/** Enough of each note to name it, without its images and chats. */
	listTitles(collectionIds: string[]): Pick<Note, 'id' | 'collection_id' | 'column_id' | 'title' | 'content' | 'updated_at'>[] {
		if (collectionIds.length === 0) return [];
		return getDatabase()
			.prepare(
				`SELECT id, collection_id, column_id, title, CASE WHEN TRIM(COALESCE(title, '')) = '' THEN content ELSE '' END AS content, updated_at
				 FROM notes WHERE collection_id IN (${collectionIds.map(() => '?').join(', ')})`
			)
			.all(...collectionIds) as Pick<Note, 'id' | 'collection_id' | 'column_id' | 'title' | 'content' | 'updated_at'>[];
	},

	getById(id: string): NoteWithImages | null {
		const db = getDatabase();
		const note = db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as Note | null;
		return note ? complete([note])[0] : null;
	},

	getRawById(id: string): Note | null {
		const db = getDatabase();
		return db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as Note | null;
	},

	create(params: {
		collectionId: string;
		title?: string | null;
		content?: string;
		/** The board column to put it in; without one it is a plain note. */
		columnId?: string | null;
		createdBy?: string | null;
	}): Note {
		const db = getDatabase();
		const id = crypto.randomUUID();
		const now = nowIso();
		const title = params.title?.trim() || null;
		const content = (params.content ?? '').slice(0, MAX_CONTENT_LENGTH);
		const column = params.columnId ? noteColumnQueries.getById(params.columnId) : null;
		const status = column?.kind ?? null;
		db.prepare(
			`INSERT INTO notes (id, collection_id, title, content, status, column_id, completed_at, position, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MIN(position), 1) - 1 FROM notes), ?, ?, ?)`
		).run(id, params.collectionId, title, content, status, column?.id ?? null, status === 'done' ? now : null, params.createdBy ?? null, now, now);
		return noteQueries.getRawById(id)!;
	},

	/**
	 * A copy of a note right below it, without its images: their files and rows
	 * are the caller's to copy, and the content still names the originals.
	 */
	duplicate(source: Note, createdBy: string | null): Note {
		const db = getDatabase();
		const copy = noteQueries.create({
			collectionId: source.collection_id,
			title: `${source.title?.trim() || 'Untitled'} (copy)`,
			content: source.content,
			columnId: source.column_id,
			createdBy
		});
		db.prepare('UPDATE notes SET priority = ?, due_date = ?, pinned = ? WHERE id = ?').run(
			source.priority, source.due_date, source.pinned, copy.id
		);
		noteQueries.move({ ids: [source.id, copy.id], beforeId: noteQueries.nextInList(source, copy.id) });
		return noteQueries.getRawById(copy.id)!;
	},

	/** The note after this one in its list, skipping `exceptId`; null at the end. */
	nextInList(note: Note, exceptId: string): string | null {
		const collection = noteCollectionQueries.getById(note.collection_id);
		if (!collection) return null;
		const list = noteQueries
			.listOrder([collection])
			.filter((n) => n.column_id === note.column_id && (n.column_id !== null || n.collection_id === note.collection_id));
		const index = list.findIndex((n) => n.id === note.id);
		return list.slice(index + 1).find((n) => n.id !== exceptId)?.id ?? null;
	},

	/** Order and placement of every note in the scopes these collections are in. */
	listOrder(collections: NoteCollection[]): OrderedNote[] {
		const ids = new Set<string>();
		for (const { scope, project_id } of collections) {
			for (const sibling of noteCollectionQueries.listByScope(scope, project_id)) ids.add(sibling.id);
		}
		if (ids.size === 0) return [];
		return getDatabase()
			.prepare(
				`SELECT id, collection_id, status, column_id, pinned, position, updated_at FROM notes
				 WHERE collection_id IN (${[...ids].map(() => '?').join(', ')}) ${NOTE_ORDER}`
			)
			.all(...ids) as OrderedNote[];
	},

	/**
	 * Move notes to another collection, another column, or another place in the
	 * list. `updated_at` is left alone: it says when the text last changed.
	 */
	move(move: NoteMove): void {
		const db = getDatabase();
		const involved = new Map<string, NoteCollection>();
		const add = (collection: NoteCollection | null) => collection && involved.set(collection.id, collection);
		for (const id of move.ids) add(noteCollectionQueries.getForNote(id));
		if (move.collectionId) add(noteCollectionQueries.getById(move.collectionId));

		const scopeKey = (place: NotePlace) => place.project_id ?? 'global';
		const columns = new Map<string, NoteColumn[]>();
		for (const collection of involved.values()) {
			if (!columns.has(scopeKey(collection))) columns.set(scopeKey(collection), noteColumnQueries.ensure(collection));
		}
		const scopes = new Map<string, string>();
		const plan = planMove(noteQueries.listOrder([...involved.values()]), move, {
			scopeOf(collectionId) {
				let scope = scopes.get(collectionId);
				if (scope === undefined) {
					const collection = noteCollectionQueries.getById(collectionId);
					scope = collection ? scopeKey(collection) : 'global';
					scopes.set(collectionId, scope);
				}
				return scope;
			},
			columnsOf: (scope) => columns.get(scope) ?? []
		});
		const now = nowIso();
		inTransaction(() => {
			const update = db.prepare(
				`UPDATE notes SET collection_id = ?1, status = ?2, position = ?3, column_id = ?6,
					completed_at = CASE WHEN ?2 = 'done' THEN COALESCE(completed_at, ?4) ELSE NULL END
				 WHERE id = ?5`
			);
			for (const [id, place] of plan) update.run(place.collection_id, place.status, place.position, now, id, place.column_id);
		});
	},

	/** Change what is shown about notes, not what they say. */
	setDetails(ids: string[], patch: { pinned?: boolean; priority?: NotePriority; dueDate?: string | null }): void {
		const db = getDatabase();
		const sets: string[] = [];
		const values: unknown[] = [];
		if (patch.pinned !== undefined) {
			sets.push('pinned = ?');
			values.push(patch.pinned ? 1 : 0);
		}
		if (patch.priority !== undefined) {
			sets.push('priority = ?');
			values.push(patch.priority);
		}
		if (patch.dueDate !== undefined) {
			sets.push('due_date = ?');
			values.push(patch.dueDate);
		}
		if (sets.length === 0 || ids.length === 0) return;
		db.prepare(`UPDATE notes SET ${sets.join(', ')} WHERE id IN (${ids.map(() => '?').join(', ')})`).run(...values, ...ids);
	},

	/** Rewrite the text of a note. Where it sits is `move`'s business. */
	update(id: string, patch: { title?: string | null; content?: string }): Note | null {
		const db = getDatabase();
		const existing = noteQueries.getRawById(id);
		if (!existing) return null;
		const now = nowIso();
		const title = patch.title !== undefined ? patch.title?.trim() || null : existing.title;
		const content = patch.content !== undefined ? patch.content.slice(0, MAX_CONTENT_LENGTH) : existing.content;
		db.prepare('UPDATE notes SET title = ?, content = ?, updated_at = ? WHERE id = ?').run(title, content, now, id);
		return { ...existing, title, content, updated_at: now };
	},

	delete(id: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM notes WHERE id = ?').run(id);
	}
};

export const noteChatQueries = {
	/** A note went out in a chat's message, for the first time or again. */
	sent(noteId: string, sessionId: string): void {
		getDatabase()
			.prepare(
				`INSERT INTO note_chats (note_id, session_id, sent_at) VALUES (?, ?, ?)
				 ON CONFLICT (note_id, session_id) DO UPDATE SET sent_at = excluded.sent_at, ended = NULL, ended_at = NULL`
			)
			.run(noteId, sessionId, nowIso());
	},

	/** How the chat's last turn ended, on every note it was sent. */
	ended(sessionId: string, state: 'answered' | 'failed' | 'stopped'): void {
		getDatabase().prepare('UPDATE note_chats SET ended = ?, ended_at = ? WHERE session_id = ?').run(state, nowIso(), sessionId);
	},

	/** The scopes holding notes this chat was sent. */
	placesOf(sessionId: string): NotePlace[] {
		return getDatabase()
			.prepare(
				`SELECT DISTINCT c.scope, c.project_id FROM note_chats l
				 JOIN notes n ON n.id = l.note_id
				 JOIN note_collections c ON c.id = n.collection_id
				 WHERE l.session_id = ?`
			)
			.all(sessionId) as NotePlace[];
	}
};

export const noteImageQueries = {
	listByNote(noteId: string): NoteImage[] {
		const db = getDatabase();
		return db.prepare('SELECT * FROM note_images WHERE note_id = ? ORDER BY created_at ASC').all(noteId) as NoteImage[];
	},

	getById(id: string): NoteImage | null {
		const db = getDatabase();
		return db.prepare('SELECT * FROM note_images WHERE id = ?').get(id) as NoteImage | null;
	},

	create(params: { noteId: string; fileName: string; mimeType: string; size: number; storagePath: string }): NoteImage {
		const db = getDatabase();
		const id = crypto.randomUUID();
		const now = nowIso();
		db.prepare(
			`INSERT INTO note_images (id, note_id, file_name, mime_type, size, storage_path, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`
		).run(id, params.noteId, params.fileName, params.mimeType, params.size, params.storagePath, now);
		return {
			id,
			note_id: params.noteId,
			file_name: params.fileName,
			mime_type: params.mimeType,
			size: params.size,
			storage_path: params.storagePath,
			created_at: now
		};
	},

	delete(id: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM note_images WHERE id = ?').run(id);
	}
};

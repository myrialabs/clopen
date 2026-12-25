/**
 * Notes Router
 *
 * A note with a `status` is a task on the board; everything else about it is
 * the same, so one set of routes serves both.
 *
 * Notes live in collections, and a collection carries the scope: `project`
 * (inside one project) or `global` (shown in every project). Access is
 * resolved through the collection on every route — a note id is never treated
 * as a capability on its own.
 *
 * Writes broadcast `notes:changed` to every device showing the collection, the
 * same way worktrees do: a note just created on another device is invisible
 * until the next reload without it. The event carries ids only — a note holds up to
 * 200 KB, so fanning the list out on every autosave would put megabytes on the
 * socket per keystroke of a long note.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';

import type { NoteCollection, NoteColumn } from '$shared/types/database/schema';
import { ws as wsServer } from '../../utils/ws';
import { requireProjectAccess } from '../access';
import {
	noteQueries,
	noteCollectionQueries,
	noteColumnQueries,
	noteImageQueries,
	type NotePlace
} from '../../database/queries/note-queries';
import { columnChangeProblem } from '$shared/utils/note-tasks';
import { canAccessCollection } from '../../notes/access';
import { collectionFileDirs, noteFileDirs, removeNoteDirs, resolveNoteImagePath } from '../../notes/storage';
import { duplicateNote } from '../../notes/duplicate';
import { onNoteChatsChanged, sendTarget, withLiveChats } from '../../notes/chats';
import { searchNotes } from '../../notes/search';
import { unlink } from 'node:fs/promises';

const scopeSchema = t.Union([t.Literal('project'), t.Literal('global')]);

const statusSchema = t.Union([
	t.Literal('todo'), t.Literal('doing'), t.Literal('review'),
	t.Literal('waiting'), t.Literal('done'), t.Literal('cancelled')
]);
const prioritySchema = t.Union([t.Literal(0), t.Literal(1), t.Literal(2), t.Literal(3)]);
const idsSchema = t.Array(t.String({ minLength: 1 }), { minItems: 1 });

const collectionSchema = t.Object({
	id: t.String(),
	name: t.String(),
	scope: scopeSchema,
	project_id: t.Union([t.String(), t.Null()]),
	position: t.Number(),
	created_by: t.Union([t.String(), t.Null()]),
	created_at: t.String(),
	updated_at: t.String()
});

const colorSchema = t.Union([
	t.Literal('slate'), t.Literal('blue'), t.Literal('cyan'), t.Literal('emerald'), t.Literal('amber'),
	t.Literal('orange'), t.Literal('red'), t.Literal('pink'), t.Literal('violet')
]);

const columnSchema = t.Object({
	id: t.String(),
	scope: scopeSchema,
	project_id: t.Union([t.String(), t.Null()]),
	name: t.String(),
	kind: statusSchema,
	color: colorSchema,
	position: t.Number(),
	sent_to: t.Union([t.String(), t.Null()]),
	next_to: t.Union([t.String(), t.Null()]),
	created_at: t.String(),
	updated_at: t.String()
});

const noteSchema = t.Object({
	id: t.String(),
	collection_id: t.String(),
	title: t.Union([t.String(), t.Null()]),
	content: t.String(),
	status: t.Union([statusSchema, t.Null()]),
	column_id: t.Union([t.String(), t.Null()]),
	priority: prioritySchema,
	due_date: t.Union([t.String(), t.Null()]),
	completed_at: t.Union([t.String(), t.Null()]),
	pinned: t.Number(),
	position: t.Number(),
	created_by: t.Union([t.String(), t.Null()]),
	created_at: t.String(),
	updated_at: t.String(),
	images: t.Array(
		t.Object({
			id: t.String(),
			note_id: t.String(),
			file_name: t.String(),
			mime_type: t.String(),
			size: t.Number(),
			storage_path: t.String(),
			created_at: t.String()
		})
	),
	chats: t.Array(
		t.Object({
			session_id: t.String(),
			project_id: t.String(),
			title: t.Union([t.String(), t.Null()]),
			state: t.Union([t.Literal('working'), t.Literal('waiting'), t.Literal('answered'), t.Literal('failed'), t.Literal('stopped')]),
			at: t.String()
		})
	)
});

/** What the column dialog sets. A column can't send a task to itself. */
const columnValues = {
	name: t.String({ minLength: 1 }),
	kind: statusSchema,
	color: colorSchema,
	sentTo: t.Union([t.String(), t.Null()]),
	nextTo: t.Union([t.String(), t.Null()])
};

function requireRoutes(columns: NoteColumn[], id: string | null, routes: { sentTo: string | null; nextTo: string | null }): void {
	for (const target of [routes.sentTo, routes.nextTo]) {
		if (target !== null && (target === id || !columns.some((c) => c.id === target))) throw new Error('Choose another column of this board');
	}
}

/** Resolve a collection and refuse the call unless it can be reached. */
function requireCollection(collectionId: string): NoteCollection {
	const collection = noteCollectionQueries.getById(collectionId);
	if (!collection) throw new Error('Access denied');
	if (!canAccessCollection(collection)) {
		throw new Error('Access denied');
	}
	return collection;
}

/** Resolve the collection a note belongs to, subject to the same check. */
function requireNoteCollection(noteId: string): NoteCollection {
	const collection = noteCollectionQueries.getForNote(noteId);
	if (!collection) throw new Error('Access denied');
	if (!canAccessCollection(collection)) {
		throw new Error('Access denied');
	}
	return collection;
}

/** The collections a set of notes is in, each checked once. */
function requireNoteCollections(noteIds: string[]): NoteCollection[] {
	const collections = new Map<string, NoteCollection>();
	for (const id of noteIds) {
		const collection = requireNoteCollection(id);
		collections.set(collection.id, collection);
	}
	return [...collections.values()];
}

/** Check `scope` can be written into before anything is created there. */
function requireScope(scope: 'project' | 'global', projectId: string | null): void {
	if (scope === 'project') {
		if (!projectId) throw new Error('projectId is required for the project scope');
		requireProjectAccess(projectId);
	}
}

/** Resolve a board column under the same rule as the notes in it. */
function requireColumn(columnId: string): NoteColumn {
	const column = noteColumnQueries.getById(columnId);
	if (!column) throw new Error('That column is gone');
	requireScope(column.scope, column.project_id);
	return column;
}

/**
 * Tell every device showing one of these scopes that something in it changed.
 *
 * A project's notes reach the project room; global ones reach every connection.
 */
function broadcast(...places: NotePlace[]): void {
	for (const { scope, project_id } of new Map(places.map((p) => [p.project_id, p])).values()) {
		const payload = { scope, projectId: project_id };
		if (scope === 'project' && project_id) wsServer.emit.project(project_id, 'notes:changed', payload);
		else wsServer.emit.global('notes:changed', payload);
	}
}

function liveNote(id: string) {
	const note = noteQueries.getById(id);
	return note ? withLiveChats([note])[0] : null;
}

onNoteChatsChanged((places) => broadcast(...places));

export const notesRouter = createRouter()
	// ---- Collections ----

	.http('notes:list', {
		data: t.Object({
			scope: scopeSchema,
			projectId: t.Optional(t.Union([t.String(), t.Null()]))
		}),
		response: t.Object({
			collections: t.Array(collectionSchema),
			/** Collections of the other scope, so a note can be moved there. */
			otherCollections: t.Array(collectionSchema),
			columns: t.Array(columnSchema),
			notes: t.Array(noteSchema)
		})
	}, async ({ data }) => {
		const projectId = data.projectId ?? null;
		requireScope(data.scope, projectId);
		const collections = noteCollectionQueries.listByScope(data.scope, projectId);
		// Before the notes are read: this may put tasks into their columns.
		const columns = noteColumnQueries.ensure({ scope: data.scope, project_id: data.scope === 'project' ? projectId : null });
		const otherCollections =
			data.scope === 'project'
				? noteCollectionQueries.listByScope('global')
				: noteCollectionQueries.listByScope('project', projectId).filter(canAccessCollection);
		return {
			collections,
			otherCollections,
			columns,
			notes: withLiveChats(noteQueries.listByCollections(collections.map((c) => c.id)))
		};
	})

	.http('notes:create-collection', {
		data: t.Object({
			name: t.String({ minLength: 1 }),
			scope: scopeSchema,
			projectId: t.Optional(t.Union([t.String(), t.Null()]))
		}),
		response: t.Object({ collection: collectionSchema })
	}, async ({ data, conn }) => {
		const projectId = data.scope === 'project' ? (data.projectId ?? null) : null;
		requireScope(data.scope, projectId);
		const collection = noteCollectionQueries.create({
			name: data.name,
			scope: data.scope,
			projectId,
			createdBy: wsServer.getUserId(conn)
		});
		broadcast(collection);
		return { collection };
	})

	.http('notes:rename-collection', {
		data: t.Object({ id: t.String({ minLength: 1 }), name: t.String({ minLength: 1 }) }),
		response: t.Object({ collection: t.Union([collectionSchema, t.Null()]) })
	}, async ({ data }) => {
		const collection = requireCollection(data.id);
		const renamed = noteCollectionQueries.rename(collection.id, data.name);
		if (renamed) broadcast(renamed);
		return { collection: renamed };
	})

	.http('notes:delete-collection', {
		data: t.Object({ id: t.String({ minLength: 1 }) }),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		const collection = requireCollection(data.id);
		// Notes and image rows cascade with the collection; the files they point
		// at do not, and only those rows know where all of them are.
		const dirs = await collectionFileDirs([collection.id]);
		noteCollectionQueries.delete(collection.id);
		await removeNoteDirs(dirs);
		broadcast(collection);
		return { ok: true };
	})

	.http('notes:move-collection', {
		data: t.Object({
			id: t.String({ minLength: 1 }),
			/** The collection to land in front of; null for the end. */
			beforeId: t.Union([t.String(), t.Null()])
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		const collection = requireCollection(data.id);
		noteCollectionQueries.move(collection, data.beforeId);
		broadcast(collection);
		return { ok: true };
	})

	// ---- Board columns ----

	.http('notes:create-column', {
		data: t.Object({
			scope: scopeSchema,
			projectId: t.Optional(t.Union([t.String(), t.Null()])),
			...columnValues
		}),
		response: t.Object({ column: columnSchema })
	}, async ({ data }) => {
		const place: NotePlace = { scope: data.scope, project_id: data.scope === 'project' ? (data.projectId ?? null) : null };
		requireScope(place.scope, place.project_id);
		// The first three come first, or a new board would consist of this one.
		requireRoutes(noteColumnQueries.ensure(place), null, data);
		const { id } = noteColumnQueries.create({ place, name: data.name, kind: data.kind, color: data.color });
		noteColumnQueries.setRoutes(id, data);
		broadcast(place);
		return { column: noteColumnQueries.getById(id)! };
	})

	.http('notes:update-column', {
		data: t.Object({ id: t.String({ minLength: 1 }), ...columnValues }),
		response: t.Object({ column: t.Union([columnSchema, t.Null()]) })
	}, async ({ data }) => {
		const column = requireColumn(data.id);
		const columns = noteColumnQueries.listByScope(column);
		const problem = columnChangeProblem(columns, column.id, data.kind);
		if (problem) throw new Error(problem);
		requireRoutes(columns, column.id, data);
		noteColumnQueries.update(column.id, data);
		noteColumnQueries.setRoutes(column.id, data);
		broadcast(column);
		return { column: noteColumnQueries.getById(column.id) };
	})

	.http('notes:move-column', {
		data: t.Object({ id: t.String({ minLength: 1 }), beforeId: t.Union([t.String(), t.Null()]) }),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		const column = requireColumn(data.id);
		noteColumnQueries.move(column, data.beforeId);
		broadcast(column);
		return { ok: true };
	})

	.http('notes:delete-column', {
		data: t.Object({
			id: t.String({ minLength: 1 }),
			/** Where its tasks go; may be null only when it has none. */
			moveTo: t.Union([t.String(), t.Null()])
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		const column = requireColumn(data.id);
		const columns = noteColumnQueries.listByScope(column);
		const problem = columnChangeProblem(columns, column.id, null);
		if (problem) throw new Error(problem);
		if (data.moveTo !== null && (data.moveTo === column.id || !columns.some((c) => c.id === data.moveTo))) {
			throw new Error('Choose another column of this board');
		}
		noteColumnQueries.delete(column.id, data.moveTo);
		broadcast(column);
		return { ok: true };
	})

	// ---- Notes ----

	// Titles of this project's and the global notes, for Quick Search.
	.http('notes:search', {
		data: t.Object({ projectId: t.Union([t.String(), t.Null()]), query: t.String() }),
		response: t.Object({
			hits: t.Array(t.Object({ id: t.String(), title: t.String(), scope: scopeSchema, collection: t.String(), column: t.Union([t.String(), t.Null()]) }))
		})
	}, async ({ data }) => {
		if (data.projectId) requireProjectAccess(data.projectId);
		return { hits: searchNotes(data.projectId, data.query) };
	})

	// What sending these to a chat would do, shown before the message is sent.
	.http('notes:send-targets', {
		data: t.Object({ ids: idsSchema }),
		response: t.Object({ targets: t.Array(t.Object({ id: t.String(), column: t.Union([t.String(), t.Null()]) })) })
	}, async ({ data }) => ({
		targets: data.ids.map((id) => {
			const collection = noteCollectionQueries.getForNote(id);
			return { id, column: collection && canAccessCollection(collection) ? (sendTarget(id)?.name ?? null) : null };
		})
	}))

	.http('notes:get', {
		data: t.Object({ id: t.String({ minLength: 1 }) }),
		response: t.Object({ note: t.Union([noteSchema, t.Null()]) })
	}, async ({ data }) => {
		requireNoteCollection(data.id);
		return { note: liveNote(data.id) };
	})

	.http('notes:create', {
		data: t.Object({
			// Either an explicit collection, or a scope whose default collection is
			// created on first use.
			collectionId: t.Optional(t.String()),
			scope: t.Optional(scopeSchema),
			projectId: t.Optional(t.Union([t.String(), t.Null()])),
			title: t.Optional(t.Union([t.String(), t.Null()])),
			content: t.Optional(t.String()),
			/** Creates a task in this column instead of a note. */
			columnId: t.Optional(t.String({ minLength: 1 }))
		}),
		response: t.Object({ note: noteSchema })
	}, async ({ data, conn }) => {
		const userId = wsServer.getUserId(conn);
		let collection: NoteCollection;
		if (data.collectionId) {
			collection = requireCollection(data.collectionId);
		} else {
			const scope = data.scope ?? 'project';
			const projectId = scope === 'project' ? (data.projectId ?? null) : null;
			requireScope(scope, projectId);
			collection = noteCollectionQueries.ensureDefault(scope, projectId, userId);
		}
		if (data.columnId) {
			const column = requireColumn(data.columnId);
			if (column.project_id !== collection.project_id) throw new Error('That column is on another board');
		}
		const note = noteQueries.create({
			collectionId: collection.id,
			title: data.title ?? null,
			content: data.content ?? '',
			columnId: data.columnId ?? null,
			createdBy: userId
		});
		broadcast(collection);
		return { note: { ...note, images: [], chats: [] } };
	})

	.http('notes:update', {
		data: t.Object({
			id: t.String({ minLength: 1 }),
			title: t.Optional(t.Union([t.String(), t.Null()])),
			content: t.Optional(t.String())
		}),
		response: t.Object({ note: t.Union([noteSchema, t.Null()]) })
	}, async ({ data }) => {
		const collection = requireNoteCollection(data.id);
		const updated = noteQueries.update(data.id, { title: data.title, content: data.content });
		if (!updated) return { note: null };
		broadcast(collection);
		return { note: liveNote(data.id) };
	})

	// Moving covers every way a note changes place: into another collection,
	// into another column (or out of the board), or up and down its own list.
	.http('notes:move', {
		data: t.Object({
			ids: idsSchema,
			collectionId: t.Optional(t.String({ minLength: 1 })),
			columnId: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
			/** The note to land in front of; null for the end, omitted for the top. */
			beforeId: t.Optional(t.Union([t.String(), t.Null()]))
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		const from = requireNoteCollections(data.ids);
		// Moving a note is only allowed between collections the caller can already
		// see, otherwise a move would be a way to read or plant one they cannot.
		const to = data.collectionId ? [requireCollection(data.collectionId)] : [];
		if (data.columnId) requireColumn(data.columnId);
		noteQueries.move(data);
		broadcast(...from, ...to);
		return { ok: true };
	})

	.http('notes:set-details', {
		data: t.Object({
			ids: idsSchema,
			pinned: t.Optional(t.Boolean()),
			priority: t.Optional(prioritySchema),
			dueDate: t.Optional(t.Union([t.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), t.Null()]))
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		const collections = requireNoteCollections(data.ids);
		const { ids, ...patch } = data;
		noteQueries.setDetails(ids, patch);
		broadcast(...collections);
		return { ok: true };
	})

	.http('notes:duplicate', {
		data: t.Object({ id: t.String({ minLength: 1 }) }),
		response: t.Object({ noteId: t.String() })
	}, async ({ data, conn }) => {
		const collection = requireNoteCollection(data.id);
		const source = noteQueries.getRawById(data.id);
		if (!source) throw new Error('That note is gone');
		const copy = await duplicateNote(source, wsServer.getUserId(conn));
		broadcast(collection);
		return { noteId: copy.id };
	})

	.http('notes:delete', {
		data: t.Object({ ids: idsSchema }),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		// Another device may have deleted some of a selection already; that is
		// no reason to keep the rest.
		const ids = data.ids.filter((id) => noteQueries.getRawById(id));
		const collections = requireNoteCollections(ids);
		const dirs = ids.flatMap((id) => noteFileDirs(id, noteQueries.getRawById(id)!.collection_id));
		for (const id of ids) noteQueries.delete(id);
		await removeNoteDirs(dirs);
		broadcast(...collections);
		return { ok: true };
	})

	.http('notes:delete-image', {
		data: t.Object({ imageId: t.String({ minLength: 1 }) }),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		const img = noteImageQueries.getById(data.imageId);
		if (!img) return { ok: true };
		const collection = requireNoteCollection(img.note_id);
		const absolute = resolveNoteImagePath(img.storage_path);
		if (absolute) await unlink(absolute).catch(() => {});
		noteImageQueries.delete(data.imageId);
		broadcast(collection);
		return { ok: true };
	})

	// Collaborative broadcast events (Server → Client)
	.emit('notes:changed', t.Object({
		scope: scopeSchema,
		projectId: t.Union([t.String(), t.Null()])
	}));

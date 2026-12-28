/**
 * Tests for the note query layer.
 *
 * The scope of a note is the scope of its collection and nothing else, so the
 * cases that matter are the ones where those two could drift apart: a global
 * collection must never carry a project id, a project collection must always
 * carry one, and the cascade has to reach notes and images through it.
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { randomUUID } from 'node:crypto';

import { initializeDatabase, closeDatabase, getDatabase } from '../index';
import { COLUMN_KINDS } from '$shared/utils/note-tasks';
import { projectQueries } from './project-queries';
import {
	noteQueries,
	noteCollectionQueries,
	noteColumnQueries,
	noteImageQueries,
	DEFAULT_COLLECTION_NAME
} from './note-queries';

let projectId: string;
let collectionId: string;
// Global collections that existed before this suite ran — never touched.
let preexistingGlobal = new Set<string>();

function makeProject(name: string): string {
	return projectQueries.create({
		name,
		// `projects.path` is unique, so a fixed path collides with whatever an
		// earlier run left behind in the test data dir.
		path: `/tmp/${name}-${randomUUID()}`,
		created_at: new Date().toISOString(),
		last_opened_at: new Date().toISOString()
	}).id;
}

beforeAll(async () => {
	await initializeDatabase();
	preexistingGlobal = new Set(noteCollectionQueries.listByScope('global').map((c) => c.id));
	projectId = makeProject('note-query-test');
	collectionId = noteCollectionQueries.create({
		name: 'General',
		scope: 'project',
		projectId
	}).id;
});

afterAll(() => {
	// Global collections outlive every project, so this suite cleans up its own
	// — only its own: sweeping every global collection once deleted all of a
	// real Clopen's global notes when the suite reached the wrong database.
	for (const c of noteCollectionQueries.listByScope('global')) {
		if (!preexistingGlobal.has(c.id)) noteCollectionQueries.delete(c.id);
	}
	projectQueries.deleteProject(projectId);
	closeDatabase();
});

describe('noteCollectionQueries', () => {
	it('drops a project id handed to a global collection instead of failing the CHECK', () => {
		const global = noteCollectionQueries.create({
			name: 'Runbooks',
			scope: 'global',
			projectId
		});
		expect(global.scope).toBe('global');
		expect(global.project_id).toBeNull();
		noteCollectionQueries.delete(global.id);
	});

	it('keeps each scope’s collections out of the other’s list', () => {
		const global = noteCollectionQueries.create({ name: 'Shared', scope: 'global' });

		const projectIds = noteCollectionQueries.listByScope('project', projectId).map((c) => c.id);
		const globalIds = noteCollectionQueries.listByScope('global').map((c) => c.id);

		expect(projectIds).toContain(collectionId);
		expect(projectIds).not.toContain(global.id);
		expect(globalIds).toContain(global.id);
		expect(globalIds).not.toContain(collectionId);

		noteCollectionQueries.delete(global.id);
	});

	it('does not leak one project’s collections into another’s', () => {
		const otherId = makeProject('note-query-other');
		expect(noteCollectionQueries.listByScope('project', otherId)).toEqual([]);
		projectQueries.deleteProject(otherId);
	});

	it('resolves the collection a note belongs to, which is where its access comes from', () => {
		const note = noteQueries.create({ collectionId, content: 'body' });
		expect(noteCollectionQueries.getForNote(note.id)?.id).toBe(collectionId);
		noteQueries.delete(note.id);
	});

	it('returns null for a note that does not exist rather than a stray collection', () => {
		expect(noteCollectionQueries.getForNote('missing-note')).toBeNull();
	});

	it('creates a default collection on first use, then reuses it', () => {
		const emptyProject = makeProject('note-query-default');
		const first = noteCollectionQueries.ensureDefault('project', emptyProject, null);
		expect(first.name).toBe(DEFAULT_COLLECTION_NAME);
		expect(noteCollectionQueries.ensureDefault('project', emptyProject, null).id).toBe(first.id);
		projectQueries.deleteProject(emptyProject);
	});

	it('cascades its notes away when deleted', () => {
		const doomed = noteCollectionQueries.create({ name: 'Doomed', scope: 'project', projectId });
		const note = noteQueries.create({ collectionId: doomed.id, content: 'bye' });
		noteCollectionQueries.delete(doomed.id);
		expect(noteQueries.getRawById(note.id)).toBeNull();
	});
});

describe('noteQueries', () => {
	it('attaches each note its own images and nothing else', () => {
		const withImages = noteQueries.create({ collectionId, content: 'has images' });
		const withoutImages = noteQueries.create({ collectionId, content: 'no images' });

		for (const name of ['a.png', 'b.png']) {
			noteImageQueries.create({
				noteId: withImages.id,
				fileName: name,
				mimeType: 'image/png',
				size: 1,
				storagePath: `notes/${collectionId}/${withImages.id}/${name}`
			});
		}

		const byId = new Map(noteQueries.listByCollection(collectionId).map((n) => [n.id, n]));
		expect(byId.get(withImages.id)?.images.map((i) => i.file_name).sort()).toEqual(['a.png', 'b.png']);
		expect(byId.get(withoutImages.id)?.images).toEqual([]);

		noteQueries.delete(withImages.id);
		noteQueries.delete(withoutImages.id);
	});

	it('lists across several collections in one call', () => {
		const other = noteCollectionQueries.create({ name: 'Specs', scope: 'project', projectId });
		const a = noteQueries.create({ collectionId, content: 'a' });
		const b = noteQueries.create({ collectionId: other.id, content: 'b' });

		expect(noteQueries.listByCollections([collectionId, other.id]).map((n) => n.id).sort()).toEqual(
			[a.id, b.id].sort()
		);
		// An empty set must not turn into "every note in the database".
		expect(noteQueries.listByCollections([])).toEqual([]);

		noteCollectionQueries.delete(other.id);
		noteQueries.delete(a.id);
	});

	it('truncates oversized content on create and on update', () => {
		const note = noteQueries.create({ collectionId, content: 'x'.repeat(250_000) });
		expect(note.content.length).toBe(200_000);
		expect(noteQueries.getById(note.id)?.content.length).toBe(200_000);

		expect(noteQueries.update(note.id, { content: 'y'.repeat(250_000) })?.content.length).toBe(200_000);
		noteQueries.delete(note.id);
	});

	it('leaves untouched fields alone when the patch omits them', () => {
		const note = noteQueries.create({ collectionId, title: 'Keep me', content: 'original' });
		const updated = noteQueries.update(note.id, { content: 'replaced' });
		expect(updated?.title).toBe('Keep me');
		expect(updated?.content).toBe('replaced');
		expect(updated?.collection_id).toBe(collectionId);
		noteQueries.delete(note.id);
	});

	it('moves a note between collections, which is what changes who can read it', () => {
		const target = noteCollectionQueries.create({ name: 'Moved', scope: 'global' });
		const note = noteQueries.create({ collectionId, content: 'travelling' });

		noteQueries.move({ ids: [note.id], collectionId: target.id });
		expect(noteQueries.getRawById(note.id)?.collection_id).toBe(target.id);
		expect(noteCollectionQueries.getForNote(note.id)?.scope).toBe('global');

		noteCollectionQueries.delete(target.id);
	});

	it('cascades image rows away with the note', () => {
		const note = noteQueries.create({ collectionId, content: 'doomed' });
		const image = noteImageQueries.create({
			noteId: note.id,
			fileName: 'c.png',
			mimeType: 'image/png',
			size: 3,
			storagePath: `notes/${collectionId}/${note.id}/c.png`
		});

		noteQueries.delete(note.id);
		expect(noteImageQueries.getById(image.id)).toBeNull();
	});

	it('opens and closes a task without touching when its text last changed', () => {
		const [todo, , finished] = noteColumnQueries.ensure({ scope: 'project', project_id: projectId });
		const task = noteQueries.create({ collectionId, title: 'Ship it', columnId: todo.id });
		noteQueries.move({ ids: [task.id], columnId: finished.id });
		const done = noteQueries.getRawById(task.id)!;
		expect(done.status).toBe('done');
		expect(done.completed_at).not.toBeNull();
		expect(done.updated_at).toBe(task.updated_at);

		// Reordering a finished task must not look like finishing it again.
		noteQueries.move({ ids: [task.id], columnId: finished.id, beforeId: null });
		expect(noteQueries.getRawById(task.id)?.completed_at).toBe(done.completed_at);

		noteQueries.move({ ids: [task.id], columnId: null });
		expect(noteQueries.getRawById(task.id)).toMatchObject({ status: null, completed_at: null });
		noteQueries.delete(task.id);
	});

	it('keeps the order it was given, new notes first and pinned ones above all', () => {
		const list = noteCollectionQueries.create({ name: 'Ordered', scope: 'project', projectId });
		const titles = () => noteQueries.listByCollection(list.id).map((n) => n.title);
		const [a, b, c] = ['a', 'b', 'c'].map((title) => noteQueries.create({ collectionId: list.id, title }));
		expect(titles()).toEqual(['c', 'b', 'a']);

		noteQueries.move({ ids: [a.id], beforeId: b.id });
		expect(titles()).toEqual(['c', 'a', 'b']);
		noteQueries.setDetails([b.id], { pinned: true, priority: 3, dueDate: '2030-01-02' });
		expect(titles()).toEqual(['b', 'c', 'a']);
		expect(noteQueries.getRawById(b.id)).toMatchObject({ pinned: 1, priority: 3, due_date: '2030-01-02' });

		noteQueries.duplicate(noteQueries.getRawById(c.id)!, null);
		expect(titles()).toEqual(['b', 'c', 'c (copy)', 'a']);
		noteCollectionQueries.delete(list.id);
	});

	it('adds collections at the end and moves them where they are dropped', () => {
		const owner = makeProject('note-query-collections');
		const [a, b, c] = ['z', 'm', 'a'].map((name) => noteCollectionQueries.create({ name, scope: 'project', projectId: owner }));
		const names = () => noteCollectionQueries.listByScope('project', owner).map((entry) => entry.name);
		expect(names()).toEqual(['z', 'm', 'a']);
		noteCollectionQueries.move(c, a.id);
		expect(names()).toEqual(['a', 'z', 'm']);
		noteCollectionQueries.move(c, null);
		expect(names()).toEqual(['z', 'm', 'a']);
		expect(b.position).toBe(1);
		projectQueries.deleteProject(owner);
	});
});

describe('noteColumnQueries', () => {
	/** A project with one collection, away from the other tests' board. */
	function board(name: string) {
		const owner = makeProject(name);
		const collection = noteCollectionQueries.create({ name: 'General', scope: 'project', projectId: owner });
		return { owner, collection, place: { scope: 'project' as const, project_id: owner } };
	}

	it('starts every board with three columns of its own, once', () => {
		const a = board('note-columns-a');
		const b = board('note-columns-b');
		const first = noteColumnQueries.ensure(a.place);
		expect(first.map((c) => [c.name, c.kind])).toEqual([['To do', 'todo'], ['Doing', 'doing'], ['Done', 'done']]);
		expect(noteColumnQueries.ensure(a.place).map((c) => c.id)).toEqual(first.map((c) => c.id));
		expect(noteColumnQueries.ensure(b.place)[0].id).not.toBe(first[0].id);
		projectQueries.deleteProject(a.owner);
		expect(noteColumnQueries.listByScope(a.place)).toEqual([]);
		projectQueries.deleteProject(b.owner);
	});

	it('puts tasks from before columns existed where their status says', () => {
		const { owner, collection, place } = board('note-columns-old');
		const note = noteQueries.create({ collectionId: collection.id, title: 'old' });
		getDatabase().prepare("UPDATE notes SET status = 'doing' WHERE id = ?").run(note.id);
		const [, doing] = noteColumnQueries.ensure(place);
		expect(noteQueries.getRawById(note.id)?.column_id).toBe(doing.id);
		projectQueries.deleteProject(owner);
	});

	it('changes what its tasks are when its kind changes', () => {
		const { owner, collection, place } = board('note-columns-kind');
		const [, doing] = noteColumnQueries.ensure(place);
		const task = noteQueries.create({ collectionId: collection.id, title: 't', columnId: doing.id });
		noteColumnQueries.update(doing.id, { name: 'Shipped', kind: 'done', color: 'pink' });
		expect(noteQueries.getRawById(task.id)).toMatchObject({ status: 'done', completed_at: expect.any(String) });
		projectQueries.deleteProject(owner);
	});

	it('takes every stage a column can stand for', () => {
		const { owner, collection, place } = board('note-columns-kinds');
		for (const { id: kind } of COLUMN_KINDS) {
			const column = noteColumnQueries.create({ place, name: kind, kind, color: 'cyan' });
			const task = noteQueries.create({ collectionId: collection.id, title: kind, columnId: column.id });
			expect(task).toMatchObject({ status: kind, column_id: column.id });
		}
		projectQueries.deleteProject(owner);
	});

	it('hands its tasks over when deleted, and refuses to drop them', () => {
		const { owner, collection, place } = board('note-columns-delete');
		const [todo, doing] = noteColumnQueries.ensure(place);
		const task = noteQueries.create({ collectionId: collection.id, title: 't', columnId: doing.id });
		expect(() => noteColumnQueries.delete(doing.id, null)).toThrow();
		expect(noteColumnQueries.getById(doing.id)).not.toBeNull();
		noteColumnQueries.delete(doing.id, todo.id);
		expect(noteQueries.getRawById(task.id)).toMatchObject({ column_id: todo.id, status: 'todo' });
		expect(noteColumnQueries.listByScope(place).map((c) => c.name)).toEqual(['To do', 'Done']);
		projectQueries.deleteProject(owner);
	});

	it('follows a task to the global board', () => {
		const { owner, collection, place } = board('note-columns-scope');
		const done = noteColumnQueries.ensure(place)[2];
		const global = noteCollectionQueries.create({ name: 'Shared', scope: 'global' });
		const task = noteQueries.create({ collectionId: collection.id, title: 't', columnId: done.id });
		noteQueries.move({ ids: [task.id], collectionId: global.id });
		const moved = noteQueries.getRawById(task.id)!;
		expect(noteColumnQueries.getById(moved.column_id!)).toMatchObject({ scope: 'global', kind: 'done' });
		noteCollectionQueries.delete(global.id);
		projectQueries.deleteProject(owner);
	});
});

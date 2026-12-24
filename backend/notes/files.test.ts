/**
 * A note's files stay where they were uploaded when the note moves, so what
 * gets deleted with a note or a collection has to follow the rows. Getting it
 * wrong deletes pictures of notes the user kept.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { closeDatabase, initializeDatabase } from '../database/index';
import { noteCollectionQueries, noteImageQueries, noteQueries } from '../database/queries/note-queries';
import { duplicateNote } from './duplicate';
import { collectionFileDirs, getCollectionNotesDir, noteFileDirs, noteImageRelPath, removeNoteDirs, resolveNoteImagePath } from './storage';

const created: string[] = [];

function collection(name: string) {
	const made = noteCollectionQueries.create({ name, scope: 'global' });
	created.push(made.id);
	return made;
}

function noteWithImage(collectionId: string) {
	const note = noteQueries.create({ collectionId, title: 'pic' });
	const storagePath = noteImageRelPath(collectionId, note.id, 'a.png');
	const path = resolveNoteImagePath(storagePath)!;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, 'png');
	const image = noteImageQueries.create({ noteId: note.id, fileName: 'a.png', mimeType: 'image/png', size: 3, storagePath });
	noteQueries.update(note.id, { content: `<img data-image-id="${image.id}" src="/api/notes/images/${image.id}">` });
	return { note: noteQueries.getRawById(note.id)!, image, path };
}

async function deleteCollection(id: string): Promise<void> {
	const dirs = await collectionFileDirs([id]);
	noteCollectionQueries.delete(id);
	await removeNoteDirs(dirs);
}

beforeAll(async () => {
	await initializeDatabase();
});

afterAll(async () => {
	for (const id of created) await deleteCollection(id);
	closeDatabase();
});

describe('note files', () => {
	it('survive deleting the collection the note was moved out of', async () => {
		const from = collection('from');
		const to = collection('to');
		const moved = noteWithImage(from.id);
		const stayed = noteWithImage(from.id);
		noteQueries.move({ ids: [moved.note.id], collectionId: to.id });

		await deleteCollection(from.id);
		expect(existsSync(moved.path)).toBe(true);
		expect(existsSync(stayed.path)).toBe(false);

		// And they go with the note's new collection, leaving nothing behind.
		await deleteCollection(to.id);
		expect(existsSync(moved.path)).toBe(false);
		expect(existsSync(getCollectionNotesDir(from.id))).toBe(false);
	});

	it('go when a moved note is deleted', async () => {
		const from = collection('from');
		const to = collection('to');
		const { note, path } = noteWithImage(from.id);
		noteQueries.move({ ids: [note.id], collectionId: to.id });
		const dirs = noteFileDirs(note.id, to.id);
		noteQueries.delete(note.id);
		await removeNoteDirs(dirs);
		expect(existsSync(path)).toBe(false);
	});

	it('are copied with a duplicate, which then stands on its own', async () => {
		const { note, image, path } = noteWithImage(collection('dup').id);
		const copy = await duplicateNote(note, null);
		const [copied] = noteImageQueries.listByNote(copy.id);
		expect(copy.content).toContain(copied.id);
		expect(copy.content).not.toContain(image.id);

		await removeNoteDirs(noteFileDirs(note.id, note.collection_id));
		expect(existsSync(path)).toBe(false);
		expect(existsSync(resolveNoteImagePath(copied.storage_path)!)).toBe(true);
	});

	it('refuses to remove anything but a note directory', async () => {
		const { note, path } = noteWithImage(collection('guard').id);
		await removeNoteDirs([getCollectionNotesDir(note.collection_id), getCollectionNotesDir(''), '/tmp']);
		expect(existsSync(path)).toBe(true);
	});
});

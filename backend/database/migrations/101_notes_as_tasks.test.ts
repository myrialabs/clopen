/**
 * The new manual order must start as the order the lists already had, and
 * existing notes must stay notes. Runs the real table migration first.
 */

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { up as createTables } from './071_create_notes_tables';
import { down, up } from './101_notes_as_tasks';

function freshDb(): Database {
	const db = new Database(':memory:');
	db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY); CREATE TABLE chat_sessions (id TEXT PRIMARY KEY)');
	createTables(db as unknown as DatabaseConnection);
	db.exec(`
		INSERT INTO projects VALUES ('p1'), ('p2');
		INSERT INTO note_collections (id, name, scope, project_id, created_at, updated_at) VALUES
			('c-todo', 'TODO', 'project', 'p1', 'x', 'x'),
			('c-doing', 'doing', 'project', 'p1', 'x', 'x'),
			('c-other', 'Alpha', 'project', 'p2', 'x', 'x'),
			('g-b', 'B', 'global', NULL, 'x', 'x'),
			('g-a', 'a', 'global', NULL, 'x', 'x');
		INSERT INTO notes (id, collection_id, content, created_at, updated_at) VALUES
			('old', 'c-todo', '', 'x', '2026-01-01'),
			('new', 'c-todo', '', 'x', '2026-03-01'),
			('mid', 'c-todo', '', 'x', '2026-02-01');
	`);
	return db;
}

const ids = (db: Database, sql: string) => (db.prepare(sql).all() as { id: string }[]).map((row) => row.id);

describe('101 notes as tasks', () => {
	test('keeps the order each list was shown in and turns no note into a task', () => {
		const db = freshDb();
		up(db as unknown as DatabaseConnection);
		expect(ids(db, 'SELECT id FROM notes ORDER BY position')).toEqual(['new', 'mid', 'old']);
		expect(ids(db, "SELECT id FROM note_collections WHERE project_id = 'p1' ORDER BY position")).toEqual(['c-doing', 'c-todo']);
		expect(ids(db, "SELECT id FROM note_collections WHERE scope = 'global' ORDER BY position")).toEqual(['g-a', 'g-b']);
		expect(ids(db, 'SELECT id FROM notes WHERE status IS NOT NULL')).toEqual([]);
	});

	test('can be undone without losing a note', () => {
		const db = freshDb();
		up(db as unknown as DatabaseConnection);
		down(db as unknown as DatabaseConnection);
		expect(ids(db, 'SELECT id FROM notes ORDER BY id')).toEqual(['mid', 'new', 'old']);
		expect(ids(db, "SELECT name AS id FROM sqlite_master WHERE name IN ('note_columns', 'note_chats')")).toEqual([]);
	});
});

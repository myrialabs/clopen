import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLITE_PREVIEW_ROWS, readSqlitePreview } from './sqlite-preview';

let dir: string;
let path: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'clopen-sqlite-preview-'));
	path = join(dir, 'app.db');
	const db = new Database(path);
	db.run('create table users (id integer primary key, name text, avatar blob)');
	db.run('create table "odd ""name""" (value integer)');
	db.run('create view admins as select * from users where id = 1');
	const insert = db.prepare('insert into users (name, avatar) values (?, ?)');
	for (let index = 0; index < SQLITE_PREVIEW_ROWS + 5; index++) insert.run(`user ${index}`, index === 0 ? new Uint8Array([1, 2, 3]) : null);
	db.close();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('readSqlitePreview', () => {
	test('lists tables and views and shows the first object', () => {
		const preview = readSqlitePreview(path);
		expect(preview.objects).toEqual([
			{ name: 'odd "name"', type: 'table' },
			{ name: 'users', type: 'table' },
			{ name: 'admins', type: 'view' }
		]);
		expect(preview.object).toBe('odd "name"');
		expect(preview.rows).toEqual([]);
	});

	test('caps the rows, counts the rest and describes blobs', () => {
		const preview = readSqlitePreview(path, 'users');
		expect(preview.columns).toEqual(['id', 'name', 'avatar']);
		expect(preview.rows).toHaveLength(SQLITE_PREVIEW_ROWS);
		expect(preview.rows[0]).toEqual([1, 'user 0', 'BLOB · 3 bytes']);
		expect(preview.rowCount).toBe(SQLITE_PREVIEW_ROWS + 5);
	});

	test('does not change the file', () => {
		const before = readFileSync(path);
		readSqlitePreview(path, 'admins');
		expect(readFileSync(path).equals(before)).toBe(true);
	});

	test('throws for a file that is not SQLite', async () => {
		const notDb = join(dir, 'notes.db');
		await Bun.write(notDb, 'just text');
		expect(() => readSqlitePreview(notDb)).toThrow();
	});
});

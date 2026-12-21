import { describe, expect, test } from 'bun:test';
import { buildQueryTemplate, changesEveryRow, looksGenerated } from './query-templates';

const COLUMNS = [
	{ name: 'id', isPrimary: true, autoIncrement: true },
	{ name: 'email' },
	{ name: 'name' }
];

describe('buildQueryTemplate', () => {
	test('SELECT leaves the cursor right after WHERE', () => {
		const t = buildQueryTemplate('postgres', 'select', { table: 'users', columns: COLUMNS });
		expect(t?.text).toBe('SELECT *\nFROM "users"\nWHERE ');
		expect(t?.cursor).toBe(t?.text.length);
	});

	test('SELECT on SQL Server caps the rows with TOP and quotes with brackets', () => {
		const t = buildQueryTemplate('mssql', 'select', { table: 'users', schema: 'dbo' });
		expect(t?.text).toBe('SELECT TOP 100 *\nFROM [dbo].[users]\nWHERE ');
	});

	test('UPDATE puts the cursor on the first editable column and filters by the key', () => {
		const t = buildQueryTemplate('mysql', 'update', { table: 'users', columns: COLUMNS });
		expect(t?.text).toBe('UPDATE `users`\nSET `email` = \nWHERE `id` = ');
		expect(t?.text.slice(0, t.cursor)).toBe('UPDATE `users`\nSET `email` = ');
	});

	test('DELETE without a single-column key leaves the WHERE open', () => {
		const t = buildQueryTemplate('sqlite', 'delete', { table: 'logs', columns: [{ name: 'a' }] });
		expect(t?.text).toBe('DELETE FROM "logs"\nWHERE ');
	});

	test('INSERT lists the columns that are not generated and opens VALUES', () => {
		const t = buildQueryTemplate('postgres', 'insert', { table: 'users', columns: COLUMNS });
		expect(t?.text).toBe('INSERT INTO "users" ("email", "name")\nVALUES ()');
		expect(t?.text.slice(0, t.cursor)).toBe('INSERT INTO "users" ("email", "name")\nVALUES (');
	});

	test('Mongo templates put the cursor inside the filter document', () => {
		const t = buildQueryTemplate('mongodb', 'select', { table: 'users' });
		expect(t).not.toBeNull();
		expect(JSON.parse(t!.text)).toEqual({ collection: 'users', op: 'find', args: [{}] });
		expect(t!.text.slice(t!.cursor - 2, t!.cursor)).toBe('{ ');
	});

	test('Redis has nothing to template', () => {
		expect(buildQueryTemplate('redis', 'select', { table: 'k' })).toBeNull();
	});
});

describe('changesEveryRow', () => {
	test('flags UPDATE and DELETE without WHERE', () => {
		expect(changesEveryRow('UPDATE users SET a = 1')).toBe(true);
		expect(changesEveryRow('  delete from users')).toBe(true);
	});

	test('accepts them with a WHERE', () => {
		expect(changesEveryRow('UPDATE users SET a = 1 WHERE id = 2')).toBe(false);
		expect(changesEveryRow('DELETE FROM users\nwhere id = 2')).toBe(false);
	});

	test('does not count a WHERE inside a string or comment', () => {
		expect(changesEveryRow("UPDATE users SET note = 'where'")).toBe(true);
		expect(changesEveryRow('DELETE FROM users -- where id = 1')).toBe(true);
	});

	test('ignores other statements', () => {
		expect(changesEveryRow('SELECT * FROM users')).toBe(false);
	});
});

describe('looksGenerated', () => {
	test('a lone integer key or a sequence default is generated', () => {
		const id = { name: 'id', type: 'integer', isPrimary: true };
		expect(looksGenerated(id, [id, { isPrimary: false }])).toBe(true);
		expect(looksGenerated({ name: 'n', type: 'bigint', default: "nextval('n_seq'::regclass)" }, [])).toBe(true);
	});

	test('a text key or one part of a composite key is not', () => {
		const code = { name: 'code', type: 'varchar(10)', isPrimary: true };
		expect(looksGenerated(code, [code])).toBe(false);
		const a = { name: 'a', type: 'int', isPrimary: true };
		expect(looksGenerated(a, [a, { isPrimary: true }])).toBe(false);
	});
});

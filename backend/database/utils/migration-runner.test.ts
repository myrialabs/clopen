/**
 * Migrations either happen completely or not at all, so a start that is
 * interrupted halfway — a crash, Ctrl+C, a restart from the UI — leaves a
 * schema the next start can still migrate.
 */

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { MigrationRunner, NewerDataError, type Migration } from './migration-runner';
import { migrations } from '../migrations';

/** As production opens it (backend/database/utils/connection.ts). */
function freshDb(): Database {
	const db = new Database(':memory:');
	db.exec('PRAGMA foreign_keys = ON');
	return db;
}

function runner(db: Database, list: Migration[]): MigrationRunner {
	const migrationRunner = new MigrationRunner(db as unknown as DatabaseConnection);
	for (const migration of list) migrationRunner.addMigration(migration);
	return migrationRunner;
}

function tableExists(db: Database, name: string): boolean {
	return !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

describe('MigrationRunner', () => {
	test('every migration runs on an empty database', async () => {
		const db = freshDb();
		const migrationRunner = runner(db, migrations as Migration[]);
		await migrationRunner.runMigrations();
		expect(migrationRunner.getPendingMigrations()).toEqual([]);
	});

	test('refuses data a newer Clopen already migrated, and changes nothing', async () => {
		const db = freshDb();
		const newer = runner(db, [
			{ id: '001', description: 'a', up: (d) => d.exec('CREATE TABLE a (x)'), down: () => {} },
			{ id: '002', description: 'b', up: (d) => d.exec('CREATE TABLE b (x)'), down: () => {} }
		]);
		await newer.runMigrations();
		const older = runner(db, [
			{ id: '001', description: 'a', up: (d) => d.exec('CREATE TABLE a (x)'), down: () => {} },
			{ id: '003', description: 'c', up: (d) => d.exec('CREATE TABLE c (x)'), down: () => {} }
		]);
		const error = await older.runMigrations().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NewerDataError);
		expect((error as NewerDataError).migrationIds).toEqual(['002']);
		expect((error as Error).message).toContain('bun add -g @myrialabs/clopen@latest');
		expect(tableExists(db, 'c')).toBe(false);
	});

	test('in development (or when allowed) it carries on past them and runs its own', async () => {
		const db = freshDb();
		await runner(db, [
			{ id: '001', description: 'a', up: (d) => d.exec('CREATE TABLE a (x)'), down: () => {} },
			{ id: '093', description: 'another branch', up: (d) => d.exec('CREATE TABLE z (x)'), down: () => {} }
		]).runMigrations();
		const ours = runner(db, [
			{ id: '001', description: 'a', up: (d) => d.exec('CREATE TABLE a (x)'), down: () => {} },
			{ id: '091', description: 'ours', up: (d) => d.exec('CREATE TABLE ours (x)'), down: () => {} }
		]);
		await ours.runMigrations({ newerData: 'warn' });
		expect(tableExists(db, 'ours')).toBe(true);
	});

	test('a migration that fails halfway leaves nothing behind, and runs again next time', async () => {
		const db = freshDb();
		let fail = true;
		const migration: Migration = {
			id: '001',
			description: 'two steps',
			up: (conn) => {
				conn.exec('CREATE TABLE first_step (id TEXT)');
				if (fail) throw new Error('interrupted');
				conn.exec('CREATE TABLE second_step (id TEXT)');
			},
			down: () => {}
		};

		await expect(runner(db, [migration]).runMigrations()).rejects.toThrow('interrupted');
		expect(tableExists(db, 'first_step')).toBe(false);
		expect(runner(db, [migration]).getExecutedMigrations()).toEqual([]);

		fail = false;
		await runner(db, [migration]).runMigrations();
		expect(tableExists(db, 'first_step')).toBe(true);
		expect(tableExists(db, 'second_step')).toBe(true);
		expect(runner(db, [migration]).getExecutedMigrations()).toEqual(['001']);
	});

	test('a table rebuild with foreignKeysOff keeps the rows that reference the table', async () => {
		const seeded = () => {
			const db = freshDb();
			db.exec('CREATE TABLE parent (id TEXT PRIMARY KEY, kind TEXT)');
			db.exec('CREATE TABLE child (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES parent(id) ON DELETE CASCADE)');
			db.exec(`INSERT INTO parent VALUES ('p1', 'a')`);
			db.exec(`INSERT INTO child VALUES ('c1', 'p1')`);
			return db;
		};

		const rebuild = (foreignKeysOff: boolean): Migration => ({
			id: '001',
			description: 'rebuild parent',
			foreignKeysOff,
			up: (conn) => {
				conn.exec('CREATE TABLE parent_new (id TEXT PRIMARY KEY, kind TEXT NOT NULL)');
				conn.exec('INSERT INTO parent_new SELECT id, kind FROM parent');
				conn.exec('DROP TABLE parent');
				conn.exec('ALTER TABLE parent_new RENAME TO parent');
			},
			down: () => {}
		});

		// Why the flag exists: with foreign keys on, dropping the old table
		// cascade-deletes the children.
		const unsafe = seeded();
		await runner(unsafe, [rebuild(false)]).runMigrations();
		expect(unsafe.query('SELECT id FROM child').all()).toEqual([]);

		const db = seeded();
		await runner(db, [rebuild(true)]).runMigrations();
		expect(db.query('SELECT id FROM child').all()).toEqual([{ id: 'c1' }]);
		// And foreign keys are enforced again afterwards.
		expect((db.query('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
	});

	test('a rebuild that fails with foreignKeysOff rolls back and turns foreign keys back on', async () => {
		const db = freshDb();
		const migration: Migration = {
			id: '001',
			description: 'fails',
			foreignKeysOff: true,
			up: (conn) => {
				conn.exec('CREATE TABLE half (id TEXT)');
				throw new Error('interrupted');
			},
			down: () => {}
		};
		await expect(runner(db, [migration]).runMigrations()).rejects.toThrow('interrupted');
		expect(tableExists(db, 'half')).toBe(false);
		expect((db.query('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
	});
});

describe('migration sources', () => {
	const dir = join(import.meta.dir, '../migrations');
	const files = readdirSync(dir).filter(file => /^\d{3}_.*\.ts$/.test(file) && !file.endsWith('.test.ts'));

	const TURNS_OFF_FOREIGN_KEYS = /PRAGMA\s+foreign_keys\s*=\s*OFF/i;
	const OPENS_TRANSACTION = /exec\(\s*['"`]\s*(BEGIN|COMMIT|ROLLBACK)\b/i;

	test.each(files)('%s declares foreignKeysOff exactly when its SQL turns them off', (file) => {
		const source = readFileSync(join(dir, file), 'utf-8');
		const entry = (migrations as Migration[]).find(migration => migration.id === file.slice(0, 3));
		expect(entry).toBeDefined();
		expect(!!entry!.foreignKeysOff).toBe(TURNS_OFF_FOREIGN_KEYS.test(source));
	});

	test.each(files)('%s leaves the transaction to the runner', (file) => {
		// A migration's own BEGIN fails inside the runner's, and its own COMMIT
		// would separate the change from its record again.
		expect(OPENS_TRANSACTION.test(readFileSync(join(dir, file), 'utf-8'))).toBe(false);
	});
});

/**
 * The migrations that did not use to be wrapped, run over data rather than an
 * empty database: the rebuild in 056 must keep the rows that cascade from the
 * table it rebuilds, and 086 must still reduce two accounts to the owner.
 */
describe('existing migrations over data', () => {
	async function migratedTo(lastBefore: string): Promise<Database> {
		const db = freshDb();
		await runner(db, (migrations as Migration[]).filter(migration => migration.id < lastBefore)).runMigrations();
		return db;
	}

	/** Insert a row, filling the NOT NULL columns the test does not care about. */
	function insert(db: Database, table: string, values: Record<string, string | null>): void {
		const columns = db.query(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number; dflt_value: unknown; pk: number }[];
		const row: Record<string, string | null> = { ...values };
		for (const column of columns) {
			if (!column.notnull || column.dflt_value !== null || column.pk || column.name in row) continue;
			row[column.name] = column.name.endsWith('_at') ? new Date().toISOString() : `${table}-${column.name}`;
		}
		const keys = Object.keys(row);
		db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map(key => row[key]));
	}

	async function migrateRest(db: Database): Promise<void> {
		const migrationRunner = runner(db, migrations as Migration[]);
		await migrationRunner.runMigrations();
		expect(migrationRunner.getPendingMigrations()).toEqual([]);
		expect((db.query('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
		expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
	}

	test('056 keeps the query history of the connection table it rebuilds', async () => {
		const db = await migratedTo('056');
		insert(db, 'db_client_connections', { id: 'c1', name: 'pg', driver: 'postgres' });
		insert(db, 'db_client_query_history', { id: 'h1', connection_id: 'c1', status: 'success' });

		await migrateRest(db);
		expect(db.query('SELECT id FROM db_client_connections').all()).toEqual([{ id: 'c1' }]);
		expect(db.query('SELECT id FROM db_client_query_history').all()).toEqual([{ id: 'h1' }]);
	});

	test('086 reduces two accounts to the owner and keeps the chats', async () => {
		const db = await migratedTo('086');
		insert(db, 'users', { id: 'owner', role: 'admin', created_at: '2020-01-01T00:00:00Z' });
		insert(db, 'users', { id: 'member', role: 'member', created_at: '2021-01-01T00:00:00Z' });
		insert(db, 'projects', { id: 'p1', name: 'Repo', path: '/tmp/clopen-migration-test-repo', kind: 'project', owner_user_id: null });
		insert(db, 'chat_sessions', { id: 's1', project_id: 'p1' });
		insert(db, 'auth_sessions', { id: 'a-member', user_id: 'member', token_hash: 'h-member' });
		insert(db, 'auth_sessions', { id: 'a-owner', user_id: 'owner', token_hash: 'h-owner' });

		await migrateRest(db);
		expect(db.query('SELECT id FROM users').all()).toEqual([{ id: 'owner' }]);
		expect(db.query('SELECT id FROM auth_sessions').all()).toEqual([{ id: 'a-owner' }]);
		expect(db.query('SELECT id FROM chat_sessions').all()).toEqual([{ id: 's1' }]);
	});
});

/**
 * Moving the work tables into git hosting.
 *
 * What must survive is what a person chose — a pinned repository, a branch
 * template, a transition — and the link between an issue and the worktree
 * opened for it. What must NOT survive is a detection frozen into a row: it
 * is derived from the remotes now, and keeping it would be a second answer.
 * Accounts lose the `work` capability without losing any other.
 *
 * Runs against a real in-memory SQLite: the migration IS the SQL.
 */

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { up } from './093_git_hosting_tables';

function freshDb(): Database {
	const db = new Database(':memory:');
	db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY)`);
	db.exec(`CREATE TABLE worktrees (id TEXT PRIMARY KEY)`);
	db.exec(`CREATE TABLE chat_sessions (id TEXT PRIMARY KEY)`);
	db.exec(`CREATE TABLE integration_accounts (id TEXT PRIMARY KEY, capabilities TEXT NOT NULL DEFAULT '[]')`);
	db.exec(`
		CREATE TABLE work_bindings (
			project_id TEXT NOT NULL, account_id TEXT NOT NULL, locator TEXT NOT NULL,
			detected INTEGER NOT NULL DEFAULT 0, default_branch TEXT,
			config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
			PRIMARY KEY (project_id, account_id)
		)
	`);
	db.exec(`
		CREATE TABLE work_links (
			id TEXT PRIMARY KEY, project_id TEXT NOT NULL, account_id TEXT NOT NULL,
			item_kind TEXT NOT NULL, item_identifier TEXT NOT NULL, item_title TEXT, item_url TEXT,
			worktree_id TEXT, session_id TEXT, branch TEXT, created_at TEXT NOT NULL
		)
	`);
	db.exec(`INSERT INTO projects (id) VALUES ('p-detected'), ('p-pinned'), ('p-configured')`);
	db.exec(`INSERT INTO integration_accounts (id, capabilities) VALUES ('a1', '["work","agent-tools"]'), ('a2', '["work"]'), ('a3', '["agent-tools"]')`);
	return db;
}

function migrate(db: Database): void {
	up(db as unknown as DatabaseConnection);
}

describe('093 git hosting tables', () => {
	test('a detected binding is dropped, a pinned one is kept with its account', () => {
		const db = freshDb();
		db.exec(`
			INSERT INTO work_bindings VALUES
				('p-detected', 'a1', 'acme/web', 1, 'main', '{}', '2026-01-01', '2026-01-01'),
				('p-pinned',   'a1', 'acme/web', 1, 'main', '{}', '2026-01-01', '2026-01-01'),
				('p-pinned',   'a2', 'acme/issues', 0, NULL, '{}', '2026-01-01', '2026-02-01')
		`);
		migrate(db);

		expect(db.prepare(`SELECT * FROM git_hosting_bindings WHERE project_id = 'p-detected'`).get()).toBeNull();
		expect(db.prepare(`SELECT account_id, locator FROM git_hosting_bindings WHERE project_id = 'p-pinned'`).get())
			.toEqual({ account_id: 'a2', locator: 'acme/issues' });
	});

	test('a configured behaviour survives on a detected binding, renamed to the new key', () => {
		const db = freshDb();
		db.exec(`
			INSERT INTO work_bindings VALUES
				('p-configured', 'a1', 'acme/web', 1, 'main',
				 '{"transitionOnStartWork":"in progress","transitionOnPrOpen":null,"branchTemplate":"feat/{identifier}"}',
				 '2026-01-01', '2026-01-01')
		`);
		migrate(db);

		const row = db.prepare(`SELECT account_id, locator, config_json FROM git_hosting_bindings WHERE project_id = 'p-configured'`)
			.get() as { account_id: string | null; locator: string | null; config_json: string };
		expect(row.account_id).toBeNull();
		expect(row.locator).toBeNull();
		expect(JSON.parse(row.config_json)).toEqual({
			transitionOnOpen: 'in progress',
			transitionOnPrOpen: null,
			branchTemplate: 'feat/{identifier}'
		});
	});

	test('links move over keyed by repository, and the old tables are gone', () => {
		const db = freshDb();
		db.exec(`INSERT INTO work_bindings VALUES ('p-pinned', 'a1', 'acme/web', 1, 'main', '{}', '2026-01-01', '2026-01-01')`);
		db.exec(`
			INSERT INTO work_links VALUES
				('l1', 'p-pinned', 'a1', 'issue', '12', 'Fix it', 'https://x/12', NULL, NULL, 'issue/12-fix-it', '2026-01-02'),
				('l2', 'p-pinned', 'a9', 'pull-request', '13', NULL, NULL, NULL, NULL, 'feature', '2026-01-03')
		`);
		migrate(db);

		const links = db.prepare(`SELECT id, locator, branch FROM git_hosting_item_links ORDER BY id`).all();
		expect(links).toEqual([
			{ id: 'l1', locator: 'acme/web', branch: 'issue/12-fix-it' },
			// Its account's binding is gone; the branch is still how it is found.
			{ id: 'l2', locator: '', branch: 'feature' }
		]);
		const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((row) => row.name);
		expect(tables).not.toContain('work_bindings');
		expect(tables).not.toContain('work_links');
	});

	test('accounts lose only the work capability', () => {
		const db = freshDb();
		migrate(db);
		const rows = db.prepare(`SELECT id, capabilities FROM integration_accounts ORDER BY id`).all() as { id: string; capabilities: string }[];
		expect(rows.map((row) => [row.id, JSON.parse(row.capabilities)])).toEqual([
			['a1', ['agent-tools']],
			['a2', []],
			['a3', ['agent-tools']]
		]);
	});

	test('a fresh install with no work tables just creates the new ones', () => {
		const db = new Database(':memory:');
		db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY)`);
		db.exec(`CREATE TABLE worktrees (id TEXT PRIMARY KEY)`);
		db.exec(`CREATE TABLE chat_sessions (id TEXT PRIMARY KEY)`);
		migrate(db);
		const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((row) => row.name);
		expect(tables).toContain('git_hosting_bindings');
		expect(tables).toContain('git_hosting_item_links');
	});
});

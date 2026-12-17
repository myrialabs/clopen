/**
 * The Cursor → Grok Build rename must move every stored `cursor` engine id and
 * nothing else: the same word is a pagination key in other settings, and a text
 * replace would have corrupted them.
 *
 * Runs against a real in-memory SQLite with only the columns the migration
 * touches, so the SQL (json_set on messages, the scoped WHERE clauses) is what
 * gets exercised.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import { join } from 'node:path';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { getClopenDir } from '$backend/utils/paths';
import { up } from './098_rename_cursor_to_grok_build';

function freshDb(): Database {
	const db = new Database(':memory:');
	db.exec(`
		CREATE TABLE engine_providers (id INTEGER PRIMARY KEY, engine_type TEXT, slug TEXT, name TEXT, npm TEXT);
		CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, engine TEXT, provider TEXT);
		CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
		CREATE TABLE permission_sets (id INTEGER PRIMARY KEY, engine TEXT);
		CREATE TABLE engine_transcript_aliases (engine TEXT, session_id TEXT, PRIMARY KEY (engine, session_id)) WITHOUT ROWID;
		CREATE TABLE usage_records (id INTEGER PRIMARY KEY, engine TEXT, provider TEXT);
		CREATE TABLE usage_session_totals (engine TEXT, session_key TEXT, totals TEXT, PRIMARY KEY (engine, session_key));
		CREATE TABLE usage_budgets (id INTEGER PRIMARY KEY, scope TEXT, scope_value TEXT);
		CREATE TABLE quota_snapshots (account_key TEXT PRIMARY KEY, identity_key TEXT);
		CREATE TABLE skill_settings (slug TEXT PRIMARY KEY, engines TEXT, location TEXT);
		CREATE TABLE storage_session_index (session_id TEXT PRIMARY KEY, engine_refs TEXT);
		CREATE TABLE subagents (id INTEGER PRIMARY KEY, model_by_engine TEXT, tools_by_engine TEXT);
		CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, tool_overrides TEXT);
		CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
	`);
	return db;
}

const run = (db: Database) => up(db as unknown as DatabaseConnection);
const one = (db: Database, sql: string): unknown => db.prepare(sql).get();
const json = (db: Database, sql: string): unknown => JSON.parse((db.prepare(sql).get() as { v: string }).v);

describe('098 rename cursor → grok-build', () => {
	test('renames the provider, sessions and the engine stamp on their messages only', () => {
		const db = freshDb();
		db.exec(`
			INSERT INTO engine_providers VALUES (1, 'cursor', 'cursor', 'Cursor', '@cursor/sdk');
			INSERT INTO chat_sessions VALUES ('s1', 'cursor', 'cursor'), ('s2', 'codex', 'openai');
			INSERT INTO messages VALUES
				('m1', 's1', '{"type":"assistant","engine":{"type":"cursor","provider":"cursor","model":{"id":"composer-2.5"}}}'),
				('m2', 's2', '{"type":"assistant","engine":{"type":"codex","provider":"openai"}}');
		`);
		run(db);

		expect(one(db, `SELECT engine_type, slug, name, npm FROM engine_providers`)).toEqual({
			engine_type: 'grok-build', slug: 'grok-build', name: 'Grok Build', npm: '@cursor/sdk'
		});
		expect(one(db, `SELECT engine, provider FROM chat_sessions WHERE id = 's1'`)).toEqual({ engine: 'grok-build', provider: 'grok-build' });
		expect(one(db, `SELECT engine, provider FROM chat_sessions WHERE id = 's2'`)).toEqual({ engine: 'codex', provider: 'openai' });

		const m1 = json(db, `SELECT data AS v FROM messages WHERE id = 'm1'`) as { engine: { type: string; provider: string; model: { id: string } } };
		expect(m1.engine).toEqual({ type: 'grok-build', provider: 'grok-build', model: { id: 'composer-2.5' } });
		const m2 = json(db, `SELECT data AS v FROM messages WHERE id = 'm2'`) as { engine: { type: string } };
		expect(m2.engine.type).toBe('codex');
	});

	test('renames id columns and JSON maps, lists and settings', () => {
		const db = freshDb();
		db.exec(`
			INSERT INTO permission_sets VALUES (1, 'cursor'), (2, 'claude-code');
			INSERT INTO engine_transcript_aliases VALUES ('cursor', 'a');
			INSERT INTO usage_records VALUES (1, 'cursor', 'cursor'), (2, 'opencode', 'cursor');
			INSERT INTO usage_session_totals VALUES ('cursor', 'k', '[]');
			INSERT INTO usage_budgets VALUES (1, 'engine', 'cursor'), (2, 'provider', 'cursor'), (3, 'account', '7');
			INSERT INTO quota_snapshots VALUES ('cursor:3', 'account:cursor:3'), ('codex:1', 'account:codex:1');
			INSERT INTO skill_settings VALUES ('s', '["claude","cursor"]', 'cursor');
			INSERT INTO storage_session_index VALUES ('x', '[{"engine":"cursor","id":"a"},{"engine":"pi","id":"b"}]');
			INSERT INTO subagents VALUES (1, '{"cursor":"composer-2.5","pi":"m"}', '{"cursor":["read"]}');
			INSERT INTO mcp_servers VALUES (1, '{"search":{"engines":{"cursor":false,"codex":true}}}');
		`);
		run(db);

		expect(one(db, `SELECT group_concat(engine) AS e FROM permission_sets`)).toEqual({ e: 'grok-build,claude-code' });
		expect(one(db, `SELECT engine FROM engine_transcript_aliases`)).toEqual({ engine: 'grok-build' });
		expect(one(db, `SELECT engine, provider FROM usage_records WHERE id = 1`)).toEqual({ engine: 'grok-build', provider: 'grok-build' });
		// A provider named `cursor` under another engine is not this engine's.
		expect(one(db, `SELECT engine, provider FROM usage_records WHERE id = 2`)).toEqual({ engine: 'opencode', provider: 'cursor' });
		expect(one(db, `SELECT engine FROM usage_session_totals`)).toEqual({ engine: 'grok-build' });
		expect(one(db, `SELECT group_concat(scope_value) AS v FROM usage_budgets`)).toEqual({ v: 'grok-build,grok-build,7' });
		expect(one(db, `SELECT group_concat(account_key) AS k FROM quota_snapshots`)).toEqual({ k: 'codex:1' });

		expect(one(db, `SELECT engines, location FROM skill_settings`)).toEqual({ engines: '["claude","grok-build"]', location: 'grok-build' });
		expect(json(db, `SELECT engine_refs AS v FROM storage_session_index`)).toEqual([{ engine: 'grok-build', id: 'a' }, { engine: 'pi', id: 'b' }]);
		expect(json(db, `SELECT model_by_engine AS v FROM subagents`)).toEqual({ 'grok-build': 'composer-2.5', pi: 'm' });
		expect(json(db, `SELECT tools_by_engine AS v FROM subagents`)).toEqual({ 'grok-build': ['read'] });
		expect(json(db, `SELECT tool_overrides AS v FROM mcp_servers`)).toEqual({ search: { engines: { 'grok-build': false, codex: true } } });
	});

	test('rewrites user settings and the memory model, and leaves other uses of the word alone', () => {
		const db = freshDb();
		const user = {
			selectedEngine: 'cursor',
			selectedProvider: 'cursor',
			selectedModelId: 'composer-2.5',
			engineModelMemory: { cursor: { provider: 'cursor', id: 'composer-2.5', name: 'Composer 2.5' }, codex: { provider: 'openai', id: 'gpt', name: 'GPT' } },
			commitGenerator: { engine: 'cursor', provider: 'cursor', modelId: 'composer-2.5' },
			artifactGenerator: { engine: 'claude-code', provider: 'anthropic', modelId: 'opus' }
		};
		db.prepare(`INSERT INTO settings VALUES (?, ?)`).run('user:u1:settings', JSON.stringify(user));
		db.prepare(`INSERT INTO settings VALUES (?, ?)`).run('memory_model', JSON.stringify({ engine: 'cursor', modelId: 'composer-2.5', providerSlug: 'cursor' }));
		const progress = JSON.stringify({ state: 'done', cursor: 3988, processed: 3953 });
		db.prepare(`INSERT INTO settings VALUES (?, ?)`).run('usage.backfill_progress', progress);
		run(db);

		const next = json(db, `SELECT value AS v FROM settings WHERE key = 'user:u1:settings'`) as { selectedEngine: string; selectedProvider: string; engineModelMemory: unknown; commitGenerator: unknown; artifactGenerator: { engine: string } };
		expect(next.selectedEngine).toBe('grok-build');
		expect(next.selectedProvider).toBe('grok-build');
		expect(next.engineModelMemory).toEqual({
			'grok-build': { provider: 'grok-build', id: 'composer-2.5', name: 'Composer 2.5' },
			codex: { provider: 'openai', id: 'gpt', name: 'GPT' }
		});
		expect(next.commitGenerator).toEqual({ engine: 'grok-build', provider: 'grok-build', modelId: 'composer-2.5' });
		expect(next.artifactGenerator.engine).toBe('claude-code');

		expect(json(db, `SELECT value AS v FROM settings WHERE key = 'memory_model'`)).toEqual({ engine: 'grok-build', modelId: 'composer-2.5', providerSlug: 'grok-build' });
		expect(one(db, `SELECT value FROM settings WHERE key = 'usage.backfill_progress'`)).toEqual({ value: progress });
	});

	test('a second run, or a database without these tables, changes nothing', () => {
		const db = freshDb();
		db.exec(`INSERT INTO chat_sessions VALUES ('s1', 'cursor', 'cursor')`);
		run(db);
		run(db);
		expect(one(db, `SELECT engine FROM chat_sessions`)).toEqual({ engine: 'grok-build' });

		expect(() => run(new Database(':memory:'))).not.toThrow();
	});

	describe('data folder', () => {
		const engineDir = join(getClopenDir(), 'engine');
		const from = join(engineDir, 'cursor');
		const to = join(engineDir, 'grok-build');

		afterEach(() => {
			fs.rmSync(join(from, 'user', 'marker'), { force: true });
			fs.rmSync(join(to, 'user', 'marker'), { force: true });
			for (const dir of [join(from, 'user'), from, join(to, 'user'), to]) {
				try { fs.rmdirSync(dir); } catch { /* not empty or absent */ }
			}
		});

		test('moves the old folder so existing chats still resume', () => {
			if (fs.existsSync(from) || fs.existsSync(to)) return; // never touch a folder this test did not create
			fs.mkdirSync(join(from, 'user'), { recursive: true });
			fs.writeFileSync(join(from, 'user', 'marker'), 'x');
			run(freshDb());
			expect(fs.existsSync(from)).toBe(false);
			expect(fs.readFileSync(join(to, 'user', 'marker'), 'utf8')).toBe('x');
		});
	});
});

import fs from 'node:fs';
import { join } from 'node:path';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { getClopenDir } from '$backend/utils/paths';
import { debug } from '$shared/utils/logger';

export const description = 'Rename the Cursor engine to Grok Build (engine id cursor → grok-build)';

/**
 * Cursor is now Grok Build. Its SDK keeps the published names (`@cursor/sdk`,
 * the `Cursor` namespace, `CURSOR_API_KEY`, `.cursor/` folders), but inside
 * Clopen the engine id moves from `cursor` to `grok-build`, so every place that
 * stored the old id is rewritten:
 *
 *   - the provider row (engine type, slug, display name);
 *   - columns that hold the id as a value: chat sessions, permission sets,
 *     transcript aliases, usage records and session totals, budgets;
 *   - JSON that holds it as a key or a field: subagent model/tool maps, MCP tool
 *     overrides, skill engine lists, storage refs, per-user settings, the memory
 *     model, and the `engine` stamp on the messages of the engine's own chats;
 *   - the skill location id of `~/.cursor/skills` (the folder itself stays);
 *   - the engine's isolated data folder, `{clopenDir}/engine/cursor` →
 *     `{clopenDir}/engine/grok-build`, so existing chats still resume.
 *
 * JSON is parsed and rewritten field by field, never by text replacement: other
 * values use the word too (`usage.backfill_progress` keeps a pagination
 * `cursor`). Cached quota reads for the engine are dropped and refetched.
 *
 * Every step skips what is absent, so a fresh database or a second run does
 * nothing. Forward-only: a Clopen older than this migration does not know the
 * new id.
 */

const OLD = 'cursor';
const NEW = 'grok-build';

type Json = Record<string, unknown>;

function hasTable(db: DatabaseConnection, table: string): boolean {
	return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
}

function hasColumn(db: DatabaseConnection, table: string, column: string): boolean {
	if (!hasTable(db, table)) return false;
	return (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>)
		.some(c => c.name === column);
}

function parse(raw: unknown): unknown {
	if (typeof raw !== 'string' || !raw) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

function isObject(value: unknown): value is Json {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Move `obj[OLD]` to `obj[NEW]`, keeping an entry already under the new key. */
function renameKey(obj: Json): boolean {
	if (!(OLD in obj)) return false;
	if (!(NEW in obj)) obj[NEW] = obj[OLD];
	delete obj[OLD];
	return true;
}

/** Rewrite `obj[field]` when it holds the old id. */
function renameField(obj: Json, field: string): boolean {
	if (obj[field] !== OLD) return false;
	obj[field] = NEW;
	return true;
}

/** Rewrite one JSON column row by row; `edit` returns whether it changed the value. */
function rewriteJsonColumn(
	db: DatabaseConnection,
	table: string,
	keyColumn: string,
	column: string,
	edit: (value: unknown) => boolean,
	where = ''
): number {
	if (!hasColumn(db, table, column)) return 0;
	const rows = db.prepare(
		`SELECT ${keyColumn} AS k, ${column} AS v FROM ${table} WHERE ${column} LIKE '%${OLD}%' ${where}`
	).all() as Array<{ k: unknown; v: unknown }>;
	const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${keyColumn} = ?`);
	let changed = 0;
	for (const row of rows) {
		const value = parse(row.v);
		if (value === undefined || !edit(value)) continue;
		update.run(JSON.stringify(value), row.k);
		changed++;
	}
	return changed;
}

/** Rewrite a plain column holding the old id. */
function renameValue(db: DatabaseConnection, table: string, column: string, where = ''): void {
	if (!hasColumn(db, table, column)) return;
	db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ? ${where}`).run(NEW, OLD);
}

/** `{ engine, provider }` pairs — a chat model picked for some feature. */
function editModelRef(obj: unknown, providerField = 'provider'): boolean {
	if (!isObject(obj) || obj.engine !== OLD) return false;
	obj.engine = NEW;
	renameField(obj, providerField);
	return true;
}

function editUserSettings(value: unknown): boolean {
	if (!isObject(value)) return false;
	let changed = false;
	if (value.selectedEngine === OLD) {
		value.selectedEngine = NEW;
		renameField(value, 'selectedProvider');
		changed = true;
	}
	const memory = value.engineModelMemory;
	if (isObject(memory) && renameKey(memory)) {
		const entry = memory[NEW];
		if (isObject(entry)) renameField(entry, 'provider');
		changed = true;
	}
	if (editModelRef(value.commitGenerator)) changed = true;
	if (editModelRef(value.artifactGenerator)) changed = true;
	return changed;
}

function migrateDatabase(db: DatabaseConnection): void {
	// Provider row.
	if (hasTable(db, 'engine_providers')) {
		db.prepare(
			`UPDATE engine_providers SET engine_type = ?, slug = ?, name = 'Grok Build' WHERE engine_type = ? AND slug = ?`
		).run(NEW, NEW, OLD, OLD);
	}

	// Columns that hold the id as a value.
	renameValue(db, 'chat_sessions', 'engine');
	renameValue(db, 'chat_sessions', 'provider', `AND engine = '${NEW}'`);
	renameValue(db, 'permission_sets', 'engine');
	renameValue(db, 'engine_transcript_aliases', 'engine');
	renameValue(db, 'usage_records', 'engine');
	renameValue(db, 'usage_records', 'provider', `AND engine = '${NEW}'`);
	renameValue(db, 'usage_budgets', 'scope_value', `AND scope IN ('engine', 'provider')`);
	renameValue(db, 'usage_session_totals', 'engine');
	renameValue(db, 'skill_settings', 'location');

	// JSON maps keyed by engine.
	rewriteJsonColumn(db, 'subagents', 'id', 'model_by_engine', v => isObject(v) && renameKey(v));
	rewriteJsonColumn(db, 'subagents', 'id', 'tools_by_engine', v => isObject(v) && renameKey(v));
	rewriteJsonColumn(db, 'mcp_servers', 'id', 'tool_overrides', value => {
		if (!isObject(value)) return false;
		let changed = false;
		for (const override of Object.values(value)) {
			if (isObject(override) && isObject(override.engines) && renameKey(override.engines)) changed = true;
		}
		return changed;
	});

	// JSON lists holding the id.
	rewriteJsonColumn(db, 'skill_settings', 'slug', 'engines', value => {
		if (!Array.isArray(value) || !value.includes(OLD)) return false;
		const next = [...new Set(value.map(e => (e === OLD ? NEW : e)))];
		value.splice(0, value.length, ...next);
		return true;
	});
	rewriteJsonColumn(db, 'storage_session_index', 'session_id', 'engine_refs', value => {
		if (!Array.isArray(value)) return false;
		let changed = false;
		for (const ref of value) if (isObject(ref) && renameField(ref, 'engine')) changed = true;
		return changed;
	});

	// Settings: each user's chat/commit/artifact model, and the memory model.
	rewriteJsonColumn(db, 'settings', 'key', 'value', editUserSettings, `AND key LIKE 'user:%:settings'`);
	rewriteJsonColumn(db, 'settings', 'key', 'value', v => editModelRef(v, 'providerSlug'), `AND key = 'memory_model'`);

	// The engine stamp on the messages of the engine's own chats. Scoped through
	// the session so the (large) messages table is never scanned as a whole.
	if (hasColumn(db, 'messages', 'data') && hasColumn(db, 'chat_sessions', 'engine')) {
		db.prepare(`
			UPDATE messages
			SET data = json_set(
				data,
				'$.engine.type', ?,
				'$.engine.provider', CASE WHEN json_extract(data, '$.engine.provider') = ? THEN ? ELSE json_extract(data, '$.engine.provider') END
			)
			WHERE session_id IN (SELECT id FROM chat_sessions WHERE engine = ?)
				AND json_valid(data)
				AND json_extract(data, '$.engine.type') = ?
		`).run(NEW, OLD, NEW, NEW, OLD);
	}

	// Cached quota reads are keyed `<engine>:<account>`; drop them and refetch.
	if (hasTable(db, 'quota_snapshots')) {
		db.prepare(`DELETE FROM quota_snapshots WHERE account_key LIKE ?`).run(`${OLD}:%`);
	}
}

/** Move the engine's isolated data folder. Never clobbers a folder already in use. */
function moveDataFolder(): void {
	const engineDir = join(getClopenDir(), 'engine');
	const from = join(engineDir, OLD);
	const to = join(engineDir, NEW);
	try {
		if (!fs.existsSync(from)) return;
		if (fs.existsSync(to)) {
			debug.warn('migration', `grok-build: ${to} already exists — leaving ${from} in place`);
			return;
		}
		fs.renameSync(from, to);
		debug.log('migration', `grok-build: moved ${from} → ${to}`);
	} catch (err) {
		debug.warn('migration', `grok-build: failed to move ${from} → ${to}: ${err instanceof Error ? err.message : String(err)}`);
	}
}

export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Renaming the Cursor engine to Grok Build...');
	const run = () => migrateDatabase(db);
	if (db.transaction) db.transaction(run)();
	else run();
	moveDataFolder();
	debug.log('migration', 'Cursor engine renamed to Grok Build');
};

export const down = (): void => {
	// No-op. The rename is forward-only: the engine id `cursor` no longer exists
	// in code, so restoring it would leave rows nothing can read.
};

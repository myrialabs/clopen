import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Track token usage, cost, provider quotas and spend budgets';

/**
 * Four tables back Settings → Usage and the quota chip in the chat header.
 *
 *   - `usage_records` — one row per model per turn: tokens, requests and USD.
 *     `origin` tells a row recorded as the turn finished ('live') from one
 *     rebuilt out of messages saved before this table existed ('backfill').
 *     Rows keep the account and project names they were spent under, so a
 *     deleted account or project still adds up.
 *   - `usage_session_totals` — the running totals an engine reported for one
 *     of its sessions. Claude, Codex and Qwen report spend cumulatively across
 *     resume and fork, so a turn's own spend is "this total minus the total
 *     of the session it resumed from".
 *   - `quota_snapshots` — the last quota read for each engine account
 *     (`engine:accountId`), so the chip shows numbers right after a restart.
 *     `identity_key` names the remote account behind it: one ChatGPT sign-in
 *     held by Codex, Pi and Cline shares one, and is shown once.
 *   - `usage_budgets` — spend limits the owner sets, plus which alert level
 *     already fired in the current period so an alert is sent once.
 *
 * `usage.backfill_cutoff` marks where live recording begins: the backfill only
 * reads messages older than it, so the two never count the same turn.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating usage tables...');

	db.exec(`
		CREATE TABLE IF NOT EXISTS usage_records (
			id                 INTEGER PRIMARY KEY AUTOINCREMENT,
			created_at         TEXT NOT NULL,
			engine             TEXT NOT NULL,
			provider           TEXT NOT NULL DEFAULT '',
			model              TEXT NOT NULL DEFAULT '',
			account_id         INTEGER,
			account_name       TEXT,
			project_id         TEXT,
			chat_session_id    TEXT,
			input_tokens       INTEGER NOT NULL DEFAULT 0,
			output_tokens      INTEGER NOT NULL DEFAULT 0,
			cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
			cache_write_tokens INTEGER NOT NULL DEFAULT 0,
			reasoning_tokens   INTEGER NOT NULL DEFAULT 0,
			requests           INTEGER NOT NULL DEFAULT 0,
			cost_usd           REAL,
			cost_source        TEXT NOT NULL,
			billing_kind       TEXT NOT NULL,
			origin             TEXT NOT NULL
		)
	`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_records_created_at ON usage_records(created_at)`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_records_session ON usage_records(chat_session_id)`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_records_account ON usage_records(account_id, created_at)`);

	db.exec(`
		CREATE TABLE IF NOT EXISTS usage_session_totals (
			engine      TEXT NOT NULL,
			session_key TEXT NOT NULL,
			totals      TEXT NOT NULL,
			updated_at  TEXT NOT NULL,
			PRIMARY KEY (engine, session_key)
		)
	`);

	db.exec(`
		CREATE TABLE IF NOT EXISTS quota_snapshots (
			account_key  TEXT PRIMARY KEY,
			identity_key TEXT NOT NULL,
			data         TEXT NOT NULL,
			fetched_at   TEXT NOT NULL
		)
	`);

	db.exec(`
		CREATE TABLE IF NOT EXISTS usage_budgets (
			id           INTEGER PRIMARY KEY AUTOINCREMENT,
			scope        TEXT NOT NULL,
			scope_value  TEXT,
			period       TEXT NOT NULL,
			limit_usd    REAL NOT NULL,
			alert_level  INTEGER NOT NULL DEFAULT 0,
			alert_period TEXT,
			created_at   TEXT NOT NULL
		)
	`);

	db.prepare(`INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('usage.backfill_cutoff', ?, ?)`)
		.run(new Date().toISOString(), new Date().toISOString());

	debug.log('migration', 'Usage tables created');
};

export const down = (db: DatabaseConnection): void => {
	db.exec(`DROP TABLE IF EXISTS usage_budgets`);
	db.exec(`DROP TABLE IF EXISTS quota_snapshots`);
	db.exec(`DROP TABLE IF EXISTS usage_session_totals`);
	db.exec(`DROP TABLE IF EXISTS usage_records`);
	db.prepare(`DELETE FROM settings WHERE key IN ('usage.backfill_cutoff', 'usage.backfill_progress')`).run();
};

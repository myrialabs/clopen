import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Replace the work tables with git hosting bindings and item links, drop the work capability';

/**
 * Issues & PRs stop being a separate "work" surface and become part of git
 * hosting, so three stored things change shape.
 *
 * `work_bindings` → `git_hosting_bindings`, ONE row per project.
 *   The old table held one row per (project, account), most of them detected
 *   from a git remote and frozen there. Which repository a project looks at is
 *   now derived from its remotes on every read, so a detected row is a second
 *   answer that goes stale the moment a remote changes. What survives is what
 *   a person chose: a pinned account and/or repository, and the behaviour
 *   config. `default_branch` is gone; it is read from the remote, not cached.
 *
 * `work_links` → `git_hosting_item_links`, keyed by repository, not account.
 *   "Issue 123 was opened in this worktree" is a fact about the repository.
 *   Keying it by account lost the link whenever another account served the
 *   same repository.
 *
 * `integration_accounts.capabilities` loses `work`.
 *   An account on a git host now serves everything that host offers. The
 *   toggle only gated issues and pull requests while pushing, publishing and
 *   CI were never gated, which made one account mean two different things.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating git hosting tables...');

	db.exec(`
		CREATE TABLE IF NOT EXISTS git_hosting_bindings (
			project_id  TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
			account_id  TEXT REFERENCES integration_accounts(id) ON DELETE SET NULL,
			locator     TEXT,
			config_json TEXT NOT NULL DEFAULT '{}',
			created_at  TEXT NOT NULL,
			updated_at  TEXT NOT NULL
		)
	`);

	db.exec(`
		CREATE TABLE IF NOT EXISTS git_hosting_item_links (
			id              TEXT PRIMARY KEY,
			project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
			locator         TEXT NOT NULL,
			item_kind       TEXT NOT NULL CHECK (item_kind IN ('issue','pull-request')),
			item_identifier TEXT NOT NULL,
			item_title      TEXT,
			item_url        TEXT,
			worktree_id     TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
			session_id      TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
			branch          TEXT,
			created_at      TEXT NOT NULL,
			UNIQUE (project_id, locator, item_kind, item_identifier)
		)
	`);
	db.exec(`
		CREATE INDEX IF NOT EXISTS idx_git_hosting_item_links_branch
		ON git_hosting_item_links(project_id, branch)
	`);

	const hasOldTables = db.prepare(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_bindings'`
	).get() as { name: string } | null;

	if (hasOldTables) {
		migrateBindings(db);
		migrateLinks(db);
		db.exec('DROP TABLE IF EXISTS work_links');
		db.exec('DROP TABLE IF EXISTS work_bindings');
	}

	dropWorkCapability(db);
	debug.log('migration', 'Git hosting tables created');
};

interface OldBinding {
	project_id: string;
	account_id: string;
	locator: string;
	detected: number;
	config_json: string;
	updated_at: string;
}

/** The old config JSON, with `transitionOnStartWork` renamed to `transitionOnOpen`. */
function renameConfigKeys(raw: string): string {
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown> | null;
		if (!parsed || typeof parsed !== 'object') return '{}';
		if ('transitionOnStartWork' in parsed) {
			parsed.transitionOnOpen = parsed.transitionOnStartWork;
			delete parsed.transitionOnStartWork;
		}
		return JSON.stringify(parsed);
	} catch {
		return '{}';
	}
}

function migrateBindings(db: DatabaseConnection): void {
	const rows = db.prepare(
		`SELECT project_id, account_id, locator, detected, config_json, updated_at FROM work_bindings ORDER BY updated_at DESC`
	).all() as OldBinding[];

	const byProject = new Map<string, OldBinding[]>();
	for (const row of rows) {
		const list = byProject.get(row.project_id) ?? [];
		list.push(row);
		byProject.set(row.project_id, list);
	}

	const insert = db.prepare(`
		INSERT OR IGNORE INTO git_hosting_bindings (project_id, account_id, locator, config_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
	`);
	const now = new Date().toISOString();

	for (const [projectId, list] of byProject) {
		// Newest first. A pin is only what someone typed; detection is redone live.
		const pinned = list.find((row) => row.detected === 0) ?? null;
		const configured = list.find((row) => row.config_json && row.config_json !== '{}') ?? null;
		if (!pinned && !configured) continue;

		insert.run(
			projectId,
			pinned?.account_id ?? null,
			pinned?.locator ?? null,
			configured ? renameConfigKeys(configured.config_json) : '{}',
			now,
			now
		);
	}
}

function migrateLinks(db: DatabaseConnection): void {
	const hasLinks = db.prepare(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_links'`
	).get() as { name: string } | null;
	if (!hasLinks) return;

	// The repository a link belonged to is the locator its account was bound to.
	// A link whose binding is gone keeps an empty locator: the PR composer finds
	// it by branch, which is the lookup that matters.
	db.exec(`
		INSERT OR IGNORE INTO git_hosting_item_links (
			id, project_id, locator, item_kind, item_identifier,
			item_title, item_url, worktree_id, session_id, branch, created_at
		)
		SELECT l.id, l.project_id, COALESCE(b.locator, ''), l.item_kind, l.item_identifier,
			l.item_title, l.item_url, l.worktree_id, l.session_id, l.branch, l.created_at
		FROM work_links l
		LEFT JOIN work_bindings b ON b.project_id = l.project_id AND b.account_id = l.account_id
	`);
}

function dropWorkCapability(db: DatabaseConnection): void {
	const hasAccounts = db.prepare(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'integration_accounts'`
	).get() as { name: string } | null;
	if (!hasAccounts) return;

	const rows = db.prepare(
		`SELECT id, capabilities FROM integration_accounts WHERE capabilities LIKE '%"work"%'`
	).all() as { id: string; capabilities: string }[];
	const update = db.prepare(`UPDATE integration_accounts SET capabilities = ? WHERE id = ?`);
	for (const row of rows) {
		try {
			const list = JSON.parse(row.capabilities) as unknown;
			if (!Array.isArray(list)) continue;
			update.run(JSON.stringify(list.filter((entry) => entry !== 'work')), row.id);
		} catch {
			// An unreadable capability list is left for the account layer to report.
		}
	}
}

export const down = (db: DatabaseConnection): void => {
	debug.log('migration', 'Dropping git hosting tables...');
	db.exec('DROP TABLE IF EXISTS git_hosting_item_links');
	db.exec('DROP TABLE IF EXISTS git_hosting_bindings');
};

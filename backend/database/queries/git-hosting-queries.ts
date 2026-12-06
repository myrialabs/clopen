/**
 * Git hosting queries — the repository a project pinned, and the worktrees
 * opened for issues and pull requests.
 *
 * Neither table holds a secret, so nothing here goes through the crypto layer:
 * a locator is `owner/repo` and the config is a behaviour flag. The credential
 * that reaches the service always comes from `integration_accounts`.
 *
 * Nothing about an item itself is stored: the service is the truthful answer
 * for titles, bodies and comments, and the only fact that cannot be re-derived
 * is which worktree someone opened for it. Which repository a project looks at
 * is not stored either unless a person chose it — it is read off the remotes.
 */

import { getDatabase } from '../index';
import type { HostItemKind, RepoBehaviour } from '$shared/types/git-hosting';
import { DEFAULT_REPO_BEHAVIOUR } from '$shared/types/git-hosting';

export interface RepoBindingRow {
	project_id: string;
	/** Account chosen to read the repository through. Null = matched from the remote. */
	account_id: string | null;
	/** Repository chosen instead of the remote's. Null = the remote's. */
	locator: string | null;
	config_json: string;
	created_at: string;
	updated_at: string;
}

export interface ItemLinkRow {
	id: string;
	project_id: string;
	locator: string;
	item_kind: HostItemKind;
	item_identifier: string;
	item_title: string | null;
	item_url: string | null;
	worktree_id: string | null;
	session_id: string | null;
	branch: string | null;
	created_at: string;
}

/**
 * Parse the stored behaviour over the defaults.
 *
 * Merging rather than replacing is deliberate: a config written before a new
 * option existed must not read back with that option `undefined`, because the
 * places that consume it treat undefined and null differently and one of them
 * would start naming branches `undefined-...`.
 */
export function parseRepoBehaviour(raw: string | null): RepoBehaviour {
	if (!raw) return { ...DEFAULT_REPO_BEHAVIOUR };
	try {
		const parsed = JSON.parse(raw) as Partial<RepoBehaviour> | null;
		return { ...DEFAULT_REPO_BEHAVIOUR, ...(parsed ?? {}) };
	} catch {
		return { ...DEFAULT_REPO_BEHAVIOUR };
	}
}

export const repoBindingQueries = {
	get(projectId: string): RepoBindingRow | null {
		const db = getDatabase();
		return db.prepare(
			`SELECT * FROM git_hosting_bindings WHERE project_id = ?`
		).get(projectId) as RepoBindingRow | null;
	},

	/** Write the pin and the behaviour together. A row with neither is deleted. */
	save(input: {
		projectId: string;
		accountId: string | null;
		locator: string | null;
		behaviour: RepoBehaviour;
	}): void {
		const db = getDatabase();
		const config = JSON.stringify(input.behaviour);
		const isDefault = JSON.stringify(parseRepoBehaviour(config)) === JSON.stringify(DEFAULT_REPO_BEHAVIOUR);
		if (!input.accountId && !input.locator && isDefault) {
			db.prepare(`DELETE FROM git_hosting_bindings WHERE project_id = ?`).run(input.projectId);
			return;
		}

		const now = new Date().toISOString();
		db.prepare(`
			INSERT INTO git_hosting_bindings (project_id, account_id, locator, config_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (project_id) DO UPDATE SET
				account_id  = excluded.account_id,
				locator     = excluded.locator,
				config_json = excluded.config_json,
				updated_at  = excluded.updated_at
		`).run(input.projectId, input.accountId, input.locator, config, now, now);
	}
};

export const itemLinkQueries = {
	getForProject(projectId: string): ItemLinkRow[] {
		const db = getDatabase();
		return db.prepare(
			`SELECT * FROM git_hosting_item_links WHERE project_id = ? ORDER BY created_at DESC`
		).all(projectId) as ItemLinkRow[];
	},

	getByItem(
		projectId: string,
		locator: string,
		itemKind: HostItemKind,
		itemIdentifier: string
	): ItemLinkRow | null {
		const db = getDatabase();
		return db.prepare(`
			SELECT * FROM git_hosting_item_links
			WHERE project_id = ? AND locator = ? AND item_kind = ? AND item_identifier = ?
		`).get(projectId, locator, itemKind, itemIdentifier) as ItemLinkRow | null;
	},

	/** Which item this branch was opened for. The PR composer's whole lookup. */
	getByBranch(projectId: string, branch: string): ItemLinkRow | null {
		const db = getDatabase();
		return db.prepare(`
			SELECT * FROM git_hosting_item_links
			WHERE project_id = ? AND branch = ?
			ORDER BY created_at DESC LIMIT 1
		`).get(projectId, branch) as ItemLinkRow | null;
	},

	upsert(input: {
		projectId: string;
		locator: string;
		itemKind: HostItemKind;
		itemIdentifier: string;
		itemTitle?: string | null;
		itemUrl?: string | null;
		worktreeId?: string | null;
		sessionId?: string | null;
		branch?: string | null;
	}): ItemLinkRow {
		const db = getDatabase();
		const now = new Date().toISOString();

		db.prepare(`
			INSERT INTO git_hosting_item_links (
				id, project_id, locator, item_kind, item_identifier,
				item_title, item_url, worktree_id, session_id, branch, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (project_id, locator, item_kind, item_identifier) DO UPDATE SET
				item_title  = excluded.item_title,
				item_url    = excluded.item_url,
				worktree_id = COALESCE(excluded.worktree_id, git_hosting_item_links.worktree_id),
				session_id  = COALESCE(excluded.session_id, git_hosting_item_links.session_id),
				branch      = excluded.branch
		`).run(
			crypto.randomUUID(),
			input.projectId,
			input.locator,
			input.itemKind,
			input.itemIdentifier,
			input.itemTitle ?? null,
			input.itemUrl ?? null,
			input.worktreeId ?? null,
			input.sessionId ?? null,
			input.branch ?? null,
			now
		);

		return this.getByItem(input.projectId, input.locator, input.itemKind, input.itemIdentifier)!;
	},

	remove(id: string): void {
		const db = getDatabase();
		db.prepare(`DELETE FROM git_hosting_item_links WHERE id = ?`).run(id);
	}
};

import { getDatabase } from '../index';
import type { SessionScopedChanges } from '$shared/types/database/schema';

/**
 * Each chat's last view of the files and what changed outside its turns (see
 * migration 096 and backend/snapshot/outside-changes.ts).
 */

export interface SessionFileTree {
	/** Path → blob hash, as the chat last saw the files. */
	tree: Record<string, string>;
	/** Repository prefix → HEAD sha at that moment. */
	heads: Array<[string, string]>;
	/** ISO time the view was taken. */
	takenAt: string;
}

/** A turn that was running when it was last written down (migration 105). */
export interface RunningTurnRow {
	session_id: string;
	project_id: string;
	root: string;
	/** The message the turn answers; null until it is saved. */
	message_id: string | null;
	/** Epoch ms. */
	started_at: number;
	/** Epoch ms the turn's agent was last seen working. */
	last_active_at: number;
	/** JSON list of what the scan before the turn left out (see SnapshotScan.unseen). */
	unseen: string;
}

export interface OutsideChangeRow {
	since: string;
	changes: SessionScopedChanges;
}

function addHashes(json: string, into: Set<string>, values: (parsed: unknown) => string[]): void {
	try {
		for (const hash of values(JSON.parse(json))) if (hash) into.add(hash);
	} catch { /* malformed row — names nothing */ }
}

const treeHashes = (parsed: unknown) => Object.values(parsed as Record<string, string>);
const changeHashes = (parsed: unknown) =>
	Object.values(parsed as SessionScopedChanges).flatMap((change) => [change.oldHash, change.newHash]);

export const fileHistoryQueries = {
	getTree(sessionId: string): SessionFileTree | null {
		const row = getDatabase()
			.prepare('SELECT tree, heads, taken_at FROM session_file_trees WHERE session_id = ?')
			.get(sessionId) as { tree: string; heads: string; taken_at: string } | undefined;
		if (!row) return null;
		try {
			return { tree: JSON.parse(row.tree), heads: JSON.parse(row.heads), takenAt: row.taken_at };
		} catch {
			return null;
		}
	},

	saveTree(sessionId: string, view: SessionFileTree): void {
		getDatabase()
			.prepare(`
				INSERT INTO session_file_trees (session_id, tree, heads, taken_at) VALUES (?, ?, ?, ?)
				ON CONFLICT(session_id) DO UPDATE SET tree = excluded.tree, heads = excluded.heads, taken_at = excluded.taken_at
			`)
			.run(sessionId, JSON.stringify(view.tree), JSON.stringify(view.heads), view.takenAt);
	},

	addOutsideChanges(sessionId: string, since: string, changes: SessionScopedChanges): void {
		if (Object.keys(changes).length === 0) return;
		getDatabase()
			.prepare('INSERT INTO session_outside_changes (session_id, since, changes) VALUES (?, ?, ?)')
			.run(sessionId, since, JSON.stringify(changes));
	},

	/** Changes made from `since` on (all of them for ''), oldest first. */
	getOutsideChangesFrom(sessionId: string, since: string): OutsideChangeRow[] {
		const rows = getDatabase()
			.prepare('SELECT since, changes FROM session_outside_changes WHERE session_id = ? AND since >= ? ORDER BY since ASC, id ASC')
			.all(sessionId, since) as Array<{ since: string; changes: string }>;
		const result: OutsideChangeRow[] = [];
		for (const row of rows) {
			try {
				result.push({ since: row.since, changes: JSON.parse(row.changes) });
			} catch { /* skip malformed */ }
		}
		return result;
	},

	saveRunningTurn(row: RunningTurnRow): void {
		getDatabase()
			.prepare(`
				INSERT OR REPLACE INTO session_running_turns
					(session_id, project_id, root, message_id, started_at, last_active_at, unseen)
				VALUES (?, ?, ?, ?, ?, ?, ?)
			`)
			.run(row.session_id, row.project_id, row.root, row.message_id, row.started_at, row.last_active_at, row.unseen);
	},

	setRunningTurnMessage(sessionId: string, messageId: string): void {
		getDatabase().prepare('UPDATE session_running_turns SET message_id = ? WHERE session_id = ?').run(messageId, sessionId);
	},

	touchRunningTurn(sessionId: string, at: number): void {
		getDatabase().prepare('UPDATE session_running_turns SET last_active_at = ? WHERE session_id = ?').run(at, sessionId);
	},

	getRunningTurn(sessionId: string): RunningTurnRow | null {
		return getDatabase().prepare('SELECT * FROM session_running_turns WHERE session_id = ?').get(sessionId) as RunningTurnRow | null;
	},

	getRunningTurns(): RunningTurnRow[] {
		return getDatabase().prepare('SELECT * FROM session_running_turns').all() as RunningTurnRow[];
	},

	removeRunningTurn(sessionId: string): void {
		getDatabase().prepare('DELETE FROM session_running_turns WHERE session_id = ?').run(sessionId);
	},

	/** Every blob a chat's history names — for cleanup when the chat goes. */
	collectSessionBlobHashes(sessionId: string): Set<string> {
		const db = getDatabase();
		const hashes = new Set<string>();
		const tree = db.prepare('SELECT tree FROM session_file_trees WHERE session_id = ?').get(sessionId) as { tree: string } | undefined;
		if (tree) addHashes(tree.tree, hashes, treeHashes);
		for (const row of db.prepare('SELECT changes FROM session_outside_changes WHERE session_id = ?').all(sessionId) as { changes: string }[]) {
			addHashes(row.changes, hashes, changeHashes);
		}
		return hashes;
	},

	/** Every blob any chat's history still names — the cleanup must keep these. */
	addAllReferencedBlobHashes(into: Set<string>): void {
		const db = getDatabase();
		for (const row of db.prepare('SELECT tree FROM session_file_trees').all() as { tree: string }[]) {
			addHashes(row.tree, into, treeHashes);
		}
		for (const row of db.prepare('SELECT changes FROM session_outside_changes').all() as { changes: string }[]) {
			addHashes(row.changes, into, changeHashes);
		}
	},

	removeSession(sessionId: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM session_outside_changes WHERE session_id = ?').run(sessionId);
		db.prepare('DELETE FROM session_file_trees WHERE session_id = ?').run(sessionId);
		db.prepare('DELETE FROM session_running_turns WHERE session_id = ?').run(sessionId);
	},

	removeProject(projectId: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM session_outside_changes WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
		db.prepare('DELETE FROM session_file_trees WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
		db.prepare('DELETE FROM session_running_turns WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
	}
};

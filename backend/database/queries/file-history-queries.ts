import { getDatabase } from '../index';
import type { FileMode, SessionScopedChanges } from '$shared/types/database/schema';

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
	/** Path → what the file is, where not plain; null when the view predates it. */
	modes: Record<string, FileMode> | null;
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

/** One file of a chat taken back on its own (migration 107). */
export interface FileUndoRow {
	/** The last message whose turn had changed the file. */
	message_id: string;
	path: string;
	/** What that turn left. */
	expected: string;
	/** What the file went back to; '' when it did not exist. */
	target: string;
	target_mode: FileMode | null;
	/** What was on disk before. */
	replaced: string;
	replaced_mode: FileMode | null;
	/** Epoch ms. */
	undone_at: number;
}

function addHashes(json: string, into: Set<string>, values: (parsed: unknown) => string[]): void {
	try {
		for (const hash of values(JSON.parse(json))) if (hash) into.add(hash);
	} catch { /* malformed row — names nothing */ }
}

const treeHashes = (parsed: unknown) => Object.values(parsed as Record<string, string>);
const changeHashes = (parsed: unknown) =>
	Object.values(parsed as SessionScopedChanges).flatMap((change) => [change.oldHash, change.newHash]);

const undoHashes = (parsed: unknown) =>
	(parsed as { files: Array<[string, { before: string; after: string }]> }).files.flatMap(([, write]) => [write.before, write.after]);

export const fileHistoryQueries = {
	getTree(sessionId: string): SessionFileTree | null {
		const row = getDatabase()
			.prepare('SELECT tree, heads, taken_at, modes FROM session_file_trees WHERE session_id = ?')
			.get(sessionId) as { tree: string; heads: string; taken_at: string; modes: string | null } | undefined;
		if (!row) return null;
		try {
			return {
				tree: JSON.parse(row.tree),
				heads: JSON.parse(row.heads),
				takenAt: row.taken_at,
				modes: row.modes ? JSON.parse(row.modes) : null
			};
		} catch {
			return null;
		}
	},

	saveTree(sessionId: string, view: SessionFileTree): void {
		getDatabase()
			.prepare(`
				INSERT INTO session_file_trees (session_id, tree, heads, taken_at, modes) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(session_id) DO UPDATE SET tree = excluded.tree, heads = excluded.heads, taken_at = excluded.taken_at, modes = excluded.modes
			`)
			.run(sessionId, JSON.stringify(view.tree), JSON.stringify(view.heads), view.takenAt, view.modes && JSON.stringify(view.modes));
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

	/** What the chat's last restore replaced, as the snapshot service wrote it. */
	saveRestoreUndo(sessionId: string, record: string): void {
		getDatabase().prepare('INSERT OR REPLACE INTO session_restore_undos (session_id, record) VALUES (?, ?)').run(sessionId, record);
	},

	getRestoreUndo(sessionId: string): string | null {
		const row = getDatabase().prepare('SELECT record FROM session_restore_undos WHERE session_id = ?').get(sessionId) as { record: string } | null;
		return row?.record ?? null;
	},

	removeRestoreUndo(sessionId: string): void {
		getDatabase().prepare('DELETE FROM session_restore_undos WHERE session_id = ?').run(sessionId);
	},

	getFileUndos(sessionId: string): FileUndoRow[] {
		return getDatabase()
			.prepare('SELECT message_id, path, expected, target, target_mode, replaced, replaced_mode, undone_at FROM session_file_undos WHERE session_id = ? ORDER BY undone_at')
			.all(sessionId) as FileUndoRow[];
	},

	saveFileUndos(sessionId: string, rows: FileUndoRow[]): void {
		const save = getDatabase().prepare(`
			INSERT OR REPLACE INTO session_file_undos
				(session_id, message_id, path, expected, target, target_mode, replaced, replaced_mode, undone_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const row of rows) {
			save.run(sessionId, row.message_id, row.path, row.expected, row.target, row.target_mode, row.replaced, row.replaced_mode, row.undone_at);
		}
	},

	removeFileUndo(sessionId: string, messageId: string, path: string): void {
		getDatabase().prepare('DELETE FROM session_file_undos WHERE session_id = ? AND message_id = ? AND path = ?').run(sessionId, messageId, path);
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
		const undo = db.prepare('SELECT record FROM session_restore_undos WHERE session_id = ?').get(sessionId) as { record: string } | null;
		if (undo) addHashes(undo.record, hashes, undoHashes);
		for (const row of this.getFileUndos(sessionId)) for (const hash of [row.expected, row.target, row.replaced]) if (hash) hashes.add(hash);
		return hashes;
	},

	/** Every blob something still needs besides the snapshots — the cleanup must keep these. */
	addAllReferencedBlobHashes(into: Set<string>): void {
		const db = getDatabase();
		for (const row of db.prepare('SELECT tree FROM session_file_trees').all() as { tree: string }[]) {
			addHashes(row.tree, into, treeHashes);
		}
		for (const row of db.prepare('SELECT changes FROM session_outside_changes').all() as { changes: string }[]) {
			addHashes(row.changes, into, changeHashes);
		}
		for (const row of db.prepare('SELECT record FROM session_restore_undos').all() as { record: string }[]) {
			addHashes(row.record, into, undoHashes);
		}
		for (const row of db.prepare('SELECT expected, target, replaced FROM session_file_undos').all() as Array<Record<string, string>>) {
			for (const hash of Object.values(row)) if (hash) into.add(hash);
		}
		// A worktree is merged back against the files as they were when it was made.
		for (const row of db.prepare('SELECT base_tree FROM worktrees').all() as { base_tree: string }[]) {
			addHashes(row.base_tree, into, treeHashes);
		}
	},

	removeSession(sessionId: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM session_outside_changes WHERE session_id = ?').run(sessionId);
		db.prepare('DELETE FROM session_file_trees WHERE session_id = ?').run(sessionId);
		db.prepare('DELETE FROM session_running_turns WHERE session_id = ?').run(sessionId);
		db.prepare('DELETE FROM session_restore_undos WHERE session_id = ?').run(sessionId);
		db.prepare('DELETE FROM session_file_undos WHERE session_id = ?').run(sessionId);
	},

	removeProject(projectId: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM session_outside_changes WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
		db.prepare('DELETE FROM session_file_trees WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
		db.prepare('DELETE FROM session_running_turns WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
		db.prepare('DELETE FROM session_restore_undos WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
		db.prepare('DELETE FROM session_file_undos WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
	}
};

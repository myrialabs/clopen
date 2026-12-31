import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Remember turns still running, and chats whose file history was cleaned up';

/**
 * What a turn changed is written down when it ends. A server that died in
 * between never did, and the next turn then took the AI's work for the user's
 * own edits: it showed no marker and an undo left it behind.
 *
 * `session_running_turns` holds the turn while it runs — the message it
 * answers, when it began, when its agent was last seen working, and the files
 * the scan had left out — so the next start can finish the record. The files
 * as they were before the turn are already in `session_file_trees`.
 *
 * `file_history_cleared_at` stays set after Storage cleaned a chat up, unlike
 * `slimmed_at`, which the next message resets: turns from before it have no
 * file records left, and an undo has to say so.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating session_running_turns...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS session_running_turns (
			session_id     TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
			project_id     TEXT NOT NULL,
			root           TEXT NOT NULL,
			message_id     TEXT,
			started_at     INTEGER NOT NULL,
			last_active_at INTEGER NOT NULL,
			unseen         TEXT NOT NULL
		)
	`);
	const columns = db.prepare(`PRAGMA table_info(chat_sessions)`).all() as { name: string }[];
	if (!columns.some((column) => column.name === 'file_history_cleared_at')) {
		db.exec(`ALTER TABLE chat_sessions ADD COLUMN file_history_cleared_at TEXT`);
		db.exec(`UPDATE chat_sessions SET file_history_cleared_at = slimmed_at WHERE slimmed_at IS NOT NULL`);
	}
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP TABLE IF EXISTS session_running_turns');
	debug.warn('migration', '⚠️ chat_sessions.file_history_cleared_at remains (SQLite drop-column)');
};

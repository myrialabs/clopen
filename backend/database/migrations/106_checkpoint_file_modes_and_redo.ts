import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Keep file permissions, symbolic links and the last undo of a chat';

/**
 * `session_file_trees.modes` holds what a file is besides its content, for the
 * files where that is worth noting (see backend/snapshot/file-entry.ts). NULL on
 * a view taken before this: nothing is known then, as opposed to "all plain".
 *
 * `session_restore_undos` keeps what a chat's last restore replaced, so it can
 * still be taken back after the server restarted.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Adding file modes and stored undos...');
	const columns = db.prepare(`PRAGMA table_info(session_file_trees)`).all() as { name: string }[];
	if (!columns.some((column) => column.name === 'modes')) {
		db.exec(`ALTER TABLE session_file_trees ADD COLUMN modes TEXT`);
	}
	db.exec(`
		CREATE TABLE IF NOT EXISTS session_restore_undos (
			session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
			record     TEXT NOT NULL
		)
	`);
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP TABLE IF EXISTS session_restore_undos');
	debug.warn('migration', '⚠️ session_file_trees.modes remains (SQLite drop-column)');
};

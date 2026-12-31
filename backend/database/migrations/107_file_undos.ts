import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Remember which changed files of a chat were undone on their own';

/**
 * `session_file_undos` holds files taken back on their own, without undoing a
 * message. Each belongs to the last message that had changed the file:
 * `expected` is what that message left, `target` what the file went back to,
 * and `replaced` what was on disk, so the undo can be taken back. The modes are
 * untyped: a number for permission bits, or the word 'link'.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating the file undo table...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS session_file_undos (
			session_id    TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
			message_id    TEXT NOT NULL,
			path          TEXT NOT NULL,
			expected      TEXT NOT NULL,
			target        TEXT NOT NULL,
			target_mode,
			replaced      TEXT NOT NULL,
			replaced_mode,
			undone_at     INTEGER NOT NULL,
			PRIMARY KEY (session_id, message_id, path)
		)
	`);
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP TABLE IF EXISTS session_file_undos');
};

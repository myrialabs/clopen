import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Remember each chat\'s last view of the files and what changed outside its turns';

/**
 * A restore used to know only what the AI changed. A `.env` the user deleted
 * between two turns was in no record, so going back could not bring it back.
 *
 * `session_file_trees` holds, per chat, the files as it last saw them (path →
 * blob hash) with the repositories' HEADs at that moment — kept in the
 * database so it survives a restart and so the blob cleanup sees its hashes.
 *
 * `session_outside_changes` holds what changed between that view and the next
 * one without the chat's AI doing it: the user's edits, another chat's work,
 * a script. `since` is when the earlier view was taken, so a restore can pick
 * the changes that happened after the point it goes back to.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating session_file_trees and session_outside_changes...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS session_file_trees (
			session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
			tree       TEXT NOT NULL,
			heads      TEXT NOT NULL,
			taken_at   TEXT NOT NULL
		)
	`);
	db.exec(`
		CREATE TABLE IF NOT EXISTS session_outside_changes (
			id         INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
			since      TEXT NOT NULL,
			changes    TEXT NOT NULL
		)
	`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_session_outside_changes_session ON session_outside_changes(session_id, since)`);
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP TABLE IF EXISTS session_outside_changes');
	db.exec('DROP TABLE IF EXISTS session_file_trees');
};

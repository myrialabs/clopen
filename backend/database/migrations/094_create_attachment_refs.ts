import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Track which chats use each stored attachment, so unused ones can be deleted';

/**
 * Attached files are kept once, by the hash of their bytes, in Clopen's
 * attachment store; every chat that uses one gets its own copy in its folder.
 * A row says "this chat uses this stored file". When the last chat using a
 * file is deleted, nothing refers to it any more and the cleanup removes it.
 *
 * Asking the message table instead would mean reading every message ever
 * sent, which on a large install is gigabytes.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating attachment_refs...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS attachment_refs (
			blob       TEXT NOT NULL,
			session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
			created_at TEXT NOT NULL,
			PRIMARY KEY (blob, session_id)
		)
	`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_attachment_refs_session ON attachment_refs(session_id)`);
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP TABLE IF EXISTS attachment_refs');
};

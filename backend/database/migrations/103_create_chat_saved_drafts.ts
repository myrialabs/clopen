import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Store named chat drafts per session';

export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating chat_saved_drafts...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS chat_saved_drafts (
			id          TEXT PRIMARY KEY,
			session_id  TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
			title       TEXT NOT NULL,
			text        TEXT NOT NULL,
			attachments TEXT NOT NULL DEFAULT '[]',
			position    INTEGER NOT NULL DEFAULT 0,
			created_at  TEXT NOT NULL,
			updated_at  TEXT NOT NULL
		)
	`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_chat_saved_drafts_session ON chat_saved_drafts(session_id, position)`);
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP INDEX IF EXISTS idx_chat_saved_drafts_session');
	db.exec('DROP TABLE IF EXISTS chat_saved_drafts');
};


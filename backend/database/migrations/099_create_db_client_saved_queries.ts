import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Let DB Client keep the queries a user saves by name';

/**
 * Query history (migration 031) records every query that ran and is pruned to
 * the newest few hundred. A query someone means to come back to — a report,
 * a fix they run every week — must not age out with the rest, so it lives in
 * its own table, kept until the user deletes it or the connection goes.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating db_client_saved_queries...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS db_client_saved_queries (
			id            TEXT PRIMARY KEY,
			connection_id TEXT NOT NULL REFERENCES db_client_connections(id) ON DELETE CASCADE,
			name          TEXT NOT NULL,
			query         TEXT NOT NULL,
			created_at    TEXT NOT NULL,
			updated_at    TEXT NOT NULL
		)
	`);
	db.exec(`
		CREATE INDEX IF NOT EXISTS idx_db_client_saved_conn
		ON db_client_saved_queries(connection_id, updated_at DESC)
	`);
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP INDEX IF EXISTS idx_db_client_saved_conn');
	db.exec('DROP TABLE IF EXISTS db_client_saved_queries');
};

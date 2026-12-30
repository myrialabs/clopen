import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Let sessions be pinned and keep the names users give them';

/**
 * `pinned_at` — when the session was pinned; NULL when it is not.
 * `title_is_custom` — 1 once the user named the session. The title is otherwise
 * taken from the first message, and that happens again after a restore to the
 * start, which must not replace a chosen name.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Adding pin and custom title to sessions...');
	db.exec('ALTER TABLE chat_sessions ADD COLUMN pinned_at TEXT');
	db.exec('ALTER TABLE chat_sessions ADD COLUMN title_is_custom INTEGER NOT NULL DEFAULT 0');
};

export const down = (db: DatabaseConnection): void => {
	db.exec('ALTER TABLE chat_sessions DROP COLUMN title_is_custom');
	db.exec('ALTER TABLE chat_sessions DROP COLUMN pinned_at');
};

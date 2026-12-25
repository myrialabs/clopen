import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Let a note be a task on a board, and let lists keep the order a user gives them';

/**
 * A task is a note in a board column; a plain note is in none. One table, so
 * the editor, images, search and mentions serve both, and turning one into the
 * other is an update instead of a copy.
 *
 * A column has a name the user picks and a `kind` that says what being in it
 * means. `notes.status` holds that kind, so everything that asks "is this
 * finished?" asks the note, whatever its column is called. Neither is held to
 * a list by a CHECK: SQLite can only change one by rebuilding the table, and
 * the kinds are checked where they come in (backend/ws/notes).
 *
 * No columns are created here. A board gets its first three when it is first
 * opened, and a task without a column is placed by its status then
 * (`noteColumnQueries.ensure`), which also covers projects created later.
 * `column_id` is no foreign key for the same reason: a task that lost its
 * column is placed again rather than lost.
 *
 * `sent_to` and `next_to` name the column a task goes to when it is sent to a
 * chat, and when the user moves it on. `note_chats` remembers which chats a
 * note was sent to; `ended` is how the chat's last turn went, null while none
 * has ended since.
 *
 * `position` starts out as the order each list was already shown in — notes by
 * last update, collections by name — so nothing moves on the day it arrives.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Adding the task board and manual order to notes...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS note_columns (
			id TEXT PRIMARY KEY,
			scope TEXT NOT NULL CHECK (scope IN ('project', 'global')),
			project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			kind TEXT NOT NULL,
			color TEXT NOT NULL,
			position INTEGER NOT NULL DEFAULT 0,
			sent_to TEXT,
			next_to TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			CHECK (
				(scope = 'project' AND project_id IS NOT NULL) OR
				(scope = 'global' AND project_id IS NULL)
			)
		)
	`);
	db.exec('CREATE INDEX IF NOT EXISTS idx_note_columns_project ON note_columns(project_id)');

	db.exec(`
		CREATE TABLE IF NOT EXISTS note_chats (
			note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
			session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
			sent_at TEXT NOT NULL,
			ended TEXT,
			ended_at TEXT,
			PRIMARY KEY (note_id, session_id)
		)
	`);
	db.exec('CREATE INDEX IF NOT EXISTS idx_note_chats_session ON note_chats(session_id)');

	db.exec('ALTER TABLE notes ADD COLUMN status TEXT');
	db.exec('ALTER TABLE notes ADD COLUMN column_id TEXT');
	db.exec('ALTER TABLE notes ADD COLUMN priority INTEGER NOT NULL DEFAULT 0');
	db.exec('ALTER TABLE notes ADD COLUMN due_date TEXT');
	db.exec('ALTER TABLE notes ADD COLUMN completed_at TEXT');
	db.exec('ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
	db.exec('ALTER TABLE notes ADD COLUMN position INTEGER NOT NULL DEFAULT 0');
	db.exec('ALTER TABLE note_collections ADD COLUMN position INTEGER NOT NULL DEFAULT 0');

	db.exec(`
		UPDATE notes SET position = (
			SELECT COUNT(*) FROM notes other
			WHERE other.collection_id = notes.collection_id
				AND (other.updated_at > notes.updated_at
					OR (other.updated_at = notes.updated_at AND other.id < notes.id))
		)
	`);
	db.exec(`
		UPDATE note_collections SET position = (
			SELECT COUNT(*) FROM note_collections other
			WHERE other.scope = note_collections.scope
				AND other.project_id IS note_collections.project_id
				AND (other.name COLLATE NOCASE < note_collections.name
					OR (other.name = note_collections.name COLLATE NOCASE AND other.id < note_collections.id))
		)
	`);
};

export const down = (db: DatabaseConnection): void => {
	debug.log('migration', 'Removing the task board and manual order from notes...');
	db.exec('ALTER TABLE note_collections DROP COLUMN position');
	for (const column of ['position', 'pinned', 'completed_at', 'due_date', 'priority', 'column_id', 'status']) {
		db.exec(`ALTER TABLE notes DROP COLUMN ${column}`);
	}
	db.exec('DROP INDEX IF EXISTS idx_note_chats_session');
	db.exec('DROP TABLE IF EXISTS note_chats');
	db.exec('DROP INDEX IF EXISTS idx_note_columns_project');
	db.exec('DROP TABLE IF EXISTS note_columns');
};


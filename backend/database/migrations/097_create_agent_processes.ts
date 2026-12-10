import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Remember the processes an AI left running in the background';

/**
 * A command an AI detaches (`nohup npm run dev &`) outlives the turn that ran
 * it, the engine, and a Clopen restart. Clopen finds such processes itself
 * (backend/agent-processes) and lists them in the chat that started them; the
 * rows keep that list across a restart, so a dev server still running after an
 * update can still be seen and stopped. A row is removed once its process is
 * gone. `started_at` with `pid` identifies the process: a recycled pid has
 * another start time.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating agent_processes...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS agent_processes (
			id              TEXT PRIMARY KEY,
			session_id      TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
			project_id      TEXT NOT NULL,
			pid             INTEGER NOT NULL,
			started_at      TEXT NOT NULL,
			title           TEXT NOT NULL,
			command         TEXT,
			tool_use_id     TEXT,
			output_path     TEXT,
			detected_at     TEXT NOT NULL
		)
	`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_processes_session ON agent_processes(session_id)`);
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP TABLE IF EXISTS agent_processes');
};

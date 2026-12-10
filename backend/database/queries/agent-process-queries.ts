import { getDatabase } from '../index';

/** A process an AI left running (see migration 097 and backend/agent-processes). */
export interface AgentProcessRow {
	id: string;
	sessionId: string;
	projectId: string;
	pid: number;
	startedAt: string;
	title: string;
	command: string | null;
	toolUseId: string | null;
	outputPath: string | null;
	detectedAt: string;
}

interface RawRow {
	id: string;
	session_id: string;
	project_id: string;
	pid: number;
	started_at: string;
	title: string;
	command: string | null;
	tool_use_id: string | null;
	output_path: string | null;
	detected_at: string;
}

const toRow = (raw: RawRow): AgentProcessRow => ({
	id: raw.id,
	sessionId: raw.session_id,
	projectId: raw.project_id,
	pid: raw.pid,
	startedAt: raw.started_at,
	title: raw.title,
	command: raw.command,
	toolUseId: raw.tool_use_id,
	outputPath: raw.output_path,
	detectedAt: raw.detected_at
});

export const agentProcessQueries = {
	all(): AgentProcessRow[] {
		return (getDatabase().prepare('SELECT * FROM agent_processes').all() as RawRow[]).map(toRow);
	},

	insert(row: AgentProcessRow): void {
		getDatabase()
			.prepare(`
				INSERT OR REPLACE INTO agent_processes
					(id, session_id, project_id, pid, started_at, title, command, tool_use_id, output_path, detected_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`)
			.run(row.id, row.sessionId, row.projectId, row.pid, row.startedAt, row.title, row.command, row.toolUseId, row.outputPath, row.detectedAt);
	},

	delete(id: string): void {
		getDatabase().prepare('DELETE FROM agent_processes WHERE id = ?').run(id);
	}
};

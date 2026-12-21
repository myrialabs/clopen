import { getDatabase } from '../index';
import type { DBDbClientSavedQueryRow } from '$shared/types/database/schema';
import type { DbClientSavedQuery } from '$shared/types/db-client';

function rowToEntry(row: DBDbClientSavedQueryRow): DbClientSavedQuery {
	return {
		id: row.id,
		connectionId: row.connection_id,
		name: row.name,
		query: row.query,
		createdAt: row.created_at,
		updatedAt: row.updated_at
	};
}

export const dbClientSavedQueryQueries = {
	list(connectionId: string): DbClientSavedQuery[] {
		const rows = getDatabase()
			.prepare('SELECT * FROM db_client_saved_queries WHERE connection_id = ? ORDER BY updated_at DESC')
			.all(connectionId) as DBDbClientSavedQueryRow[];
		return rows.map(rowToEntry);
	},

	get(id: string, connectionId: string): DbClientSavedQuery | null {
		const row = getDatabase()
			.prepare('SELECT * FROM db_client_saved_queries WHERE id = ? AND connection_id = ?')
			.get(id, connectionId) as DBDbClientSavedQueryRow | null;
		return row ? rowToEntry(row) : null;
	},

	create(input: { connectionId: string; name: string; query: string }): DbClientSavedQuery {
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		getDatabase()
			.prepare(`
				INSERT INTO db_client_saved_queries (id, connection_id, name, query, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)
			`)
			.run(id, input.connectionId, input.name, input.query, now, now);
		return this.get(id, input.connectionId) as DbClientSavedQuery;
	},

	/** Scoped to the connection, so an id from another connection changes nothing. */
	update(id: string, connectionId: string, patch: { name?: string; query?: string }): DbClientSavedQuery | null {
		const existing = this.get(id, connectionId);
		if (!existing) return null;
		getDatabase()
			.prepare('UPDATE db_client_saved_queries SET name = ?, query = ?, updated_at = ? WHERE id = ? AND connection_id = ?')
			.run(patch.name ?? existing.name, patch.query ?? existing.query, new Date().toISOString(), id, connectionId);
		return this.get(id, connectionId);
	},

	delete(id: string, connectionId: string): void {
		getDatabase()
			.prepare('DELETE FROM db_client_saved_queries WHERE id = ? AND connection_id = ?')
			.run(id, connectionId);
	}
};

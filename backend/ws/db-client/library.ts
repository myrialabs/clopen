/**
 * db-client — the queries a user comes back to: what ran before (history) and
 * what they kept by name (saved queries).
 *
 * Every call names its connection and is checked against it, so an id lifted
 * from one connection can neither read nor change another's entries.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { dbClientQueryHistoryQueries, dbClientSavedQueryQueries } from '../../database/queries';
import { requireDbClientConnection } from './access';

const NAME_MAX = 200;

function cleanName(name: string): string {
	const trimmed = name.trim().slice(0, NAME_MAX);
	if (!trimmed) throw new Error('A saved query needs a name');
	return trimmed;
}

export const libraryHandler = createRouter()
	.http('db-client:history:list', {
		data: t.Object({
			connectionId: t.String({ minLength: 1 }),
			search: t.Optional(t.String()),
			limit: t.Optional(t.Number({ minimum: 1, maximum: 200 })),
			offset: t.Optional(t.Number({ minimum: 0 }))
		}),
		response: t.Any()
	}, async ({ data }) => {
		requireDbClientConnection(data.connectionId);
		return dbClientQueryHistoryQueries.list({
			connectionId: data.connectionId,
			search: data.search,
			limit: data.limit,
			offset: data.offset
		});
	})

	.http('db-client:history:delete', {
		data: t.Object({
			connectionId: t.String({ minLength: 1 }),
			id: t.String({ minLength: 1 })
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		requireDbClientConnection(data.connectionId);
		dbClientQueryHistoryQueries.deleteOne(data.id, data.connectionId);
		return { ok: true };
	})

	.http('db-client:history:clear', {
		data: t.Object({ connectionId: t.String({ minLength: 1 }) }),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		requireDbClientConnection(data.connectionId);
		dbClientQueryHistoryQueries.deleteByConnection(data.connectionId);
		return { ok: true };
	})

	.http('db-client:saved:list', {
		data: t.Object({ connectionId: t.String({ minLength: 1 }) }),
		response: t.Any()
	}, async ({ data }) => {
		requireDbClientConnection(data.connectionId);
		return dbClientSavedQueryQueries.list(data.connectionId);
	})

	.http('db-client:saved:create', {
		data: t.Object({
			connectionId: t.String({ minLength: 1 }),
			name: t.String(),
			query: t.String({ minLength: 1 })
		}),
		response: t.Any()
	}, async ({ data }) => {
		requireDbClientConnection(data.connectionId);
		return dbClientSavedQueryQueries.create({
			connectionId: data.connectionId,
			name: cleanName(data.name),
			query: data.query
		});
	})

	.http('db-client:saved:update', {
		data: t.Object({
			connectionId: t.String({ minLength: 1 }),
			id: t.String({ minLength: 1 }),
			name: t.Optional(t.String()),
			query: t.Optional(t.String({ minLength: 1 }))
		}),
		response: t.Any()
	}, async ({ data }) => {
		requireDbClientConnection(data.connectionId);
		const updated = dbClientSavedQueryQueries.update(data.id, data.connectionId, {
			name: data.name === undefined ? undefined : cleanName(data.name),
			query: data.query
		});
		if (!updated) throw new Error('Saved query not found');
		return updated;
	})

	.http('db-client:saved:delete', {
		data: t.Object({
			connectionId: t.String({ minLength: 1 }),
			id: t.String({ minLength: 1 })
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		requireDbClientConnection(data.connectionId);
		dbClientSavedQueryQueries.delete(data.id, data.connectionId);
		return { ok: true };
	});

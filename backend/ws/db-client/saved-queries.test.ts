/**
 * Saved queries and history entries are scoped to their connection: an id
 * taken from one connection must never read, change or delete another's.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { initializeDatabase, getDatabase } from '../../database';
import {
	dbClientConnectionQueries,
	dbClientQueryHistoryQueries,
	dbClientSavedQueryQueries
} from '../../database/queries';

function connectionIds(): string[] {
	return getDatabase()
		.prepare('SELECT id FROM db_client_connections')
		.all()
		.map((row) => (row as { id: string }).id);
}

function createConnection(name: string): string {
	return dbClientConnectionQueries.createRedacted({
		name,
		driver: 'postgres',
		host: 'localhost',
		port: 5432,
		username: 'test',
		password: 'test',
		database: 'testdb',
		sslMode: 'disable',
		ssh: {
			enabled: false,
			host: '',
			port: 22,
			username: '',
			authMethod: 'password',
			password: '',
			privateKey: '',
			passphrase: ''
		},
		options: {}
	}).id;
}

describe('DB Client saved queries', () => {
	// Only the connections this test created are removed; their saved queries
	// and history go with them through ON DELETE CASCADE.
	let existing = new Set<string>();

	beforeEach(async () => {
		await initializeDatabase();
		existing = new Set(connectionIds());
	});

	afterEach(() => {
		for (const id of connectionIds()) {
			if (existing.has(id)) continue;
			dbClientConnectionQueries.delete(id);
		}
	});

	test('creates, lists newest first, updates and deletes', async () => {
		const conn = createConnection('saved-a');
		const first = dbClientSavedQueryQueries.create({ connectionId: conn, name: 'Active users', query: 'SELECT 1' });
		await Bun.sleep(5);
		const second = dbClientSavedQueryQueries.create({ connectionId: conn, name: 'Orders today', query: 'SELECT 2' });

		expect(dbClientSavedQueryQueries.list(conn).map((q) => q.id)).toEqual([second.id, first.id]);

		await Bun.sleep(5);
		const renamed = dbClientSavedQueryQueries.update(first.id, conn, { name: 'Active users (30d)' });
		expect(renamed?.name).toBe('Active users (30d)');
		expect(renamed?.query).toBe('SELECT 1');
		// An update moves the query to the top.
		expect(dbClientSavedQueryQueries.list(conn)[0].id).toBe(first.id);

		dbClientSavedQueryQueries.delete(second.id, conn);
		expect(dbClientSavedQueryQueries.list(conn).map((q) => q.id)).toEqual([first.id]);
	});

	test('an id from another connection changes nothing', () => {
		const a = createConnection('saved-b');
		const b = createConnection('saved-c');
		const saved = dbClientSavedQueryQueries.create({ connectionId: a, name: 'Mine', query: 'SELECT 1' });

		expect(dbClientSavedQueryQueries.update(saved.id, b, { name: 'Stolen' })).toBeNull();
		dbClientSavedQueryQueries.delete(saved.id, b);

		const kept = dbClientSavedQueryQueries.get(saved.id, a);
		expect(kept?.name).toBe('Mine');
	});

	test('a history entry is deleted only through its own connection', () => {
		const a = createConnection('hist-a');
		const b = createConnection('hist-b');
		const entry = dbClientQueryHistoryQueries.insert({
			connectionId: a,
			userId: null,
			query: 'SELECT 1',
			durationMs: 1,
			rowCount: 1,
			status: 'success',
			error: null
		});

		dbClientQueryHistoryQueries.deleteOne(entry.id, b);
		expect(dbClientQueryHistoryQueries.list({ connectionId: a }).total).toBe(1);

		dbClientQueryHistoryQueries.deleteOne(entry.id, a);
		expect(dbClientQueryHistoryQueries.list({ connectionId: a }).total).toBe(0);
	});
});

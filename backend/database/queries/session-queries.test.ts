/**
 * Session names and pins: a name the user chose outlives a restore to the start,
 * and a pin is a date on the session itself.
 *
 * Runs against the test data dir (`~/.clopen-test`) and deletes only the rows
 * it created.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { closeDatabase, initializeDatabase } from '../index';
import { projectQueries, sessionQueries } from './index';

let projectId: string;
const now = new Date().toISOString();

const createSession = () => sessionQueries.create({ project_id: projectId, engine: 'claude-code', started_at: now } as never).id;
/** What saving a message does to the title when the session has no HEAD. */
const firstMessage = (id: string, text: string) =>
	sessionQueries.updateOnMessage(id, { messageType: 'user', timestamp: now, headTitle: text, isFirstUserMessage: true, title: text });

beforeAll(async () => {
	await initializeDatabase();
	projectId = projectQueries.create({ name: 'session-names', path: `/tmp/session-names-${crypto.randomUUID()}`, created_at: now, last_opened_at: now } as never).id;
});

afterAll(() => {
	sessionQueries.deleteAllByProjectId(projectId);
	projectQueries.deleteProject(projectId);
	closeDatabase();
});

describe('session title', () => {
	it('follows the first message, again after a restore to the start', () => {
		const id = createSession();
		firstMessage(id, 'first prompt');
		expect(sessionQueries.getById(id)?.title).toBe('first prompt');

		sessionQueries.clearHead(id);
		firstMessage(id, 'second prompt');
		expect(sessionQueries.getById(id)?.title).toBe('second prompt');
	});

	it('keeps a name the user chose after a restore to the start', () => {
		const id = createSession();
		firstMessage(id, 'first prompt');
		sessionQueries.rename(id, 'My release plan');

		sessionQueries.clearHead(id);
		firstMessage(id, 'second prompt');

		const session = sessionQueries.getById(id);
		expect(session?.title).toBe('My release plan');
		expect(session?.head_title).toBe('second prompt');
	});
});

describe('automatic session title', () => {
	it('comes back once the chosen name is dropped', () => {
		const id = createSession();
		sessionQueries.rename(id, 'My release plan');
		sessionQueries.resetTitle(id, 'first prompt');
		expect(sessionQueries.getById(id)?.title).toBe('first prompt');

		firstMessage(id, 'second prompt');
		expect(sessionQueries.getById(id)?.title).toBe('second prompt');
	});
});

describe('session pin', () => {
	it('is set, kept when pinned again, and cleared', () => {
		const id = createSession();
		expect(sessionQueries.getById(id)?.pinned_at).toBeNull();

		sessionQueries.setPinned(id, true);
		const pinnedAt = sessionQueries.getById(id)?.pinned_at;
		expect(pinnedAt).toBeString();

		sessionQueries.setPinned(id, true);
		expect(sessionQueries.getById(id)?.pinned_at).toBe(pinnedAt);

		sessionQueries.setPinned(id, false);
		expect(sessionQueries.getById(id)?.pinned_at).toBeNull();
	});
});

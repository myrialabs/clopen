/**
 * Searching a chat finds what the chat shows, and a search over all chats says
 * which message matched so it can be opened there.
 *
 * Runs against the test data dir (`~/.clopen-test`) and deletes only the rows
 * it created.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { closeDatabase, getDatabase, initializeDatabase } from '$backend/database';
import { messageQueries, projectQueries, sessionQueries } from '$backend/database/queries';
import type { UnifiedMessage } from '$shared/types/unified';
import { searchChat } from './message-search';

let projectId: string;
const now = new Date().toISOString();
const engine = { type: 'claude-code', provider: '', model: { id: '', name: '' }, account: { id: 0, name: '' } };

const newSession = () => sessionQueries.create({ project_id: projectId, engine: 'claude-code', started_at: now } as never).id;

/** Save a message after `parent` and move the chat there. */
function say(sessionId: string, text: string, parent?: string, extra: Record<string, unknown> = {}): string {
	const message = {
		type: 'user', createdAt: now, messageId: '', sessionId: null, engine,
		parent: { messageId: null, sessionId: null, toolUseId: null }, content: [{ type: 'text', text }], ...extra
	} as unknown as UnifiedMessage;
	const { id } = messageQueries.create({ session_id: sessionId, message, parent_message_id: parent });
	sessionQueries.updateHead(sessionId, id);
	return id;
}

beforeAll(async () => {
	await initializeDatabase();
	projectId = projectQueries.create({ name: 'message-search', path: `/tmp/message-search-${crypto.randomUUID()}`, created_at: now, last_opened_at: now } as never).id;
	getDatabase().prepare('INSERT INTO workspace_projects (project_id, joined_at) VALUES (?, ?)').run(projectId, now);
});

afterAll(() => {
	sessionQueries.deleteAllByProjectId(projectId);
	getDatabase().prepare('DELETE FROM workspace_projects WHERE project_id = ?').run(projectId);
	projectQueries.deleteProject(projectId);
	closeDatabase();
});

describe('searchChat', () => {
	it('finds what was typed, oldest first, inside words too', () => {
		const session = newSession();
		const first = say(session, 'The quokkabird sings');
		const second = say(session, 'sings: a quokkabird', first);
		const third = say(session, '**QUOKKABIRD** `sings`?', second);
		expect(searchChat(session, 'kkabird sing')).toEqual({ messageIds: [first, third], mode: 'phrase' });
		expect(searchChat(session, 'kkabird').messageIds).toEqual([first, second, third]);
		expect(searchChat(session, '  ').messageIds).toEqual([]);
	});

	it('leaves out messages the user went back from', () => {
		const session = newSession();
		const root = say(session, 'start');
		const undone = say(session, 'wombatline one', root);
		const kept = say(session, 'wombatline two', root);
		expect(searchChat(session, 'wombatline').messageIds).toEqual([kept]);
		sessionQueries.updateHead(session, undone);
		expect(searchChat(session, 'wombatline').messageIds).toEqual([undone]);
	});

	it('leaves out messages the chat does not draw on their own', () => {
		const session = newSession();
		const root = say(session, 'numbatword');
		const nested = say(session, 'numbatword', root, { parent: { messageId: null, sessionId: null, toolUseId: 'call-1' } });
		say(session, 'numbatword', nested, { synthetic: true });
		expect(searchChat(session, 'numbatword').messageIds).toEqual([root]);
	});

	it('accepts the words apart only when asked, and only when they are nowhere together', () => {
		const session = newSession();
		const apart = say(session, 'the bilbyfile has a service');
		expect(searchChat(session, 'bilbyfile service').messageIds).toEqual([]);
		expect(searchChat(session, 'bilbyfile service', { anyOrder: true })).toEqual({ messageIds: [apart], mode: 'words' });
		const together = say(session, 'see bilbyfile service', apart);
		expect(searchChat(session, 'bilbyfile service', { anyOrder: true })).toEqual({ messageIds: [together], mode: 'phrase' });
		const literal = say(session, 'see bilbyfile.service', together);
		expect(searchChat(session, 'bilbyfile.service')).toEqual({ messageIds: [literal], mode: 'literal' });
	});
});

describe('search over all chats', () => {
	it('names the message that matched, punctuation in the query or not', () => {
		const session = newSession();
		const root = say(session, 'hello');
		const hit = say(session, 'open dugongfile.ts please', root);
		for (const query of ['dugongfile', 'dugongfile.ts']) {
			expect(sessionQueries.searchByMessageContent(projectId, query)[0]).toMatchObject({ sessionId: session, messageId: hit });
			expect(sessionQueries.searchGlobal(query)[0]).toMatchObject({ id: session, matchMessageId: hit });
		}
	});

	it('names the message for a session its title matched too, and lists pinned ones first', () => {
		const older = newSession();
		const hit = say(older, 'the pademelonword');
		sessionQueries.rename(older, 'pademelonword plan');
		getDatabase().prepare('UPDATE chat_sessions SET last_message_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', older);
		const newer = newSession();
		say(newer, 'more pademelonword');

		expect(sessionQueries.searchGlobal('pademelonword').map((s) => s.id)).toEqual([newer, older]);
		sessionQueries.setPinned(older, true);
		const [first] = sessionQueries.searchGlobal('pademelonword');
		expect(first).toMatchObject({ id: older, matchMessageId: hit });
	});

	it('shows scattered words only when nothing says what was typed', () => {
		const scattered = newSession();
		say(scattered, 'on linux a bettongcage');
		const ids = (query: string) => ({
			local: sessionQueries.searchByMessageContent(projectId, query).map((m) => [m.sessionId, m.exact]),
			global: sessionQueries.searchGlobal(query).map((s) => s.id)
		});
		expect(ids('bettongcage on linux')).toEqual({ local: [[scattered, false]], global: [scattered] });

		const session = newSession();
		const phrase = say(session, `${'long text around it '.repeat(40)} bettongcage on linux ${'and after it '.repeat(40)}`);
		say(session, 'linux bettongcage on linux? bettongcage, on', phrase);
		sessionQueries.setPinned(scattered, true);
		expect(ids('bettongcage on linux')).toEqual({ local: [[session, true]], global: [session] });
	});

	it('wants scattered words close together', () => {
		const near = newSession();
		say(near, 'the dunnartword failed again on staging');
		const far = newSession();
		say(far, `staging first ${'and something else '.repeat(40)} dunnartword`);
		expect(sessionQueries.searchGlobal('staging dunnartword').map((s) => s.id)).toEqual([near]);
	});

	it('takes only the last word as the start of one', () => {
		const session = newSession();
		say(session, 'potorooword waits 10 minutes');
		const found = (query: string) => sessionQueries.searchGlobal(query).map((s) => s.id);
		expect(found('waits potorooword 1')).toEqual([session]);
		expect(found('1 waits potorooword')).toEqual([]);
		expect(found('potorooword waits 1')).toEqual([session]);
	});
});

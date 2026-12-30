/**
 * Which chats the chat cleanups pick: empty ones only when nothing could still
 * want them, old ones unless pinned, "all" without the running ones, named ones
 * exactly.
 *
 * Runs against the test data dir (`~/.clopen-test`) and deletes only the rows
 * it created.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { closeDatabase, getDatabase, initializeDatabase } from '$backend/database';
import { messageQueries, projectQueries, sessionQueries } from '$backend/database/queries';
import type { UnifiedMessage } from '$shared/types/unified';
import { selectAllChats, selectEmptyChats, selectNamedChats, selectOldChats } from './chats';

const DAY = 24 * 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let projectId: string;
let oldEmpty: string;
let freshEmpty: string;
let withMessage: string;
let withDraft: string;
let openInWorkspace: string;

const engine = { type: 'claude-code', provider: '', model: { id: '', name: '' }, account: { id: 0, name: '' } };

beforeAll(async () => {
	await initializeDatabase();
	const now = new Date().toISOString();
	projectId = projectQueries.create({ name: 'chat-selection', path: `/tmp/chat-selection-${crypto.randomUUID()}`, created_at: now, last_opened_at: now } as never).id;
	const create = (startedAt: string) => sessionQueries.create({ project_id: projectId, engine: 'claude-code', started_at: startedAt } as never).id;
	oldEmpty = create(ago(3 * DAY));
	freshEmpty = create(ago(60_000));
	withMessage = create(ago(3 * DAY));
	withDraft = create(ago(3 * DAY));
	openInWorkspace = create(ago(3 * DAY));

	const message = {
		type: 'assistant', createdAt: now, messageId: '', sessionId: 'engine-session', stopReason: null, usage: null,
		parent: { messageId: null, sessionId: null, toolUseId: null }, engine, content: [{ type: 'text', text: 'hi' }]
	} as unknown as UnifiedMessage;
	const row = messageQueries.create({ session_id: withMessage, message });
	sessionQueries.updateHead(withMessage, row.id);
	sessionQueries.updateOnMessage(withMessage, { messageType: 'assistant', timestamp: now });

	getDatabase().prepare(`
		INSERT INTO workspace_projects (project_id, joined_at, current_session_id) VALUES (?, ?, ?)
		ON CONFLICT(project_id) DO UPDATE SET current_session_id = excluded.current_session_id
	`).run(projectId, now, openInWorkspace);
});

afterAll(() => {
	// Only this test's rows: the project's chats, its workspace row, the project.
	sessionQueries.deleteAllByProjectId(projectId);
	getDatabase().prepare('DELETE FROM workspace_projects WHERE project_id = ?').run(projectId);
	projectQueries.deleteProject(projectId);
	closeDatabase();
});

describe('selectEmptyChats', () => {
	it('picks a chat nothing was said in, started over a day ago', () => {
		const ids = selectEmptyChats({ active: new Set(), pendingInput: new Set([withDraft]), projectId }).map(chat => chat.id);
		expect(ids).toContain(oldEmpty);
	});

	it('keeps new chats, chats with messages, chats with a draft and the open one', () => {
		const ids = selectEmptyChats({ active: new Set(), pendingInput: new Set([withDraft]), projectId }).map(chat => chat.id);
		expect(ids).not.toContain(freshEmpty);
		expect(ids).not.toContain(withMessage);
		expect(ids).not.toContain(withDraft);
		expect(ids).not.toContain(openInWorkspace);
	});

	it('keeps a running chat', () => {
		const ids = selectEmptyChats({ active: new Set([oldEmpty]), pendingInput: new Set(), projectId }).map(chat => chat.id);
		expect(ids).not.toContain(oldEmpty);
	});
});

describe('selectOldChats', () => {
	it('leaves a pinned chat alone, for deleting and for slimming, until it is unpinned', () => {
		const pick = (excludeSlimmed: boolean) =>
			selectOldChats({ olderThanDays: 1, projectId, excludeSlimmed, active: new Set() }).map(chat => chat.id);
		expect(pick(false)).toContain(oldEmpty);

		sessionQueries.setPinned(oldEmpty, true);
		expect(pick(false)).not.toContain(oldEmpty);
		expect(pick(true)).not.toContain(oldEmpty);
		expect(pick(false)).toContain(withDraft);

		sessionQueries.setPinned(oldEmpty, false);
		expect(pick(false)).toContain(oldEmpty);
	});
});

describe('selectAllChats', () => {
	it('takes every chat of the project except running ones', () => {
		const ids = selectAllChats({ projectId, active: new Set([withMessage]) }).map(chat => chat.id).sort();
		expect(ids).toEqual([oldEmpty, freshEmpty, withDraft, openInWorkspace].sort());
	});
});

describe('selectNamedChats', () => {
	it('takes exactly the named chats that exist and are not running', () => {
		const ids = selectNamedChats([withMessage, oldEmpty, 'missing-chat', withMessage], { active: new Set([oldEmpty]) }).map(chat => chat.id);
		expect(ids).toEqual([withMessage]);
	});
});

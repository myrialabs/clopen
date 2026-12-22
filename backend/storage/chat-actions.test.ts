/**
 * The chat cleanups end to end, narrowed to chats this test creates: deleting
 * named chats, every chat of a project, and empty chats — and that each says
 * what the disk gained and what only compacting returns.
 *
 * Runs against the test data dir (`~/.clopen-test`). Every run is scoped to
 * this test's project or chats, and the history rows the runs record are
 * removed afterwards.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { closeDatabase, getDatabase, initializeDatabase } from '$backend/database';
import { messageQueries, projectQueries, sessionQueries } from '$backend/database/queries';
import type { UnifiedMessage } from '$shared/types/unified';
import { estimateCleanup, runCleanup } from './actions';

const DAY = 24 * 60 * 60_000;
const engine = { type: 'claude-code', provider: '', model: { id: '', name: '' }, account: { id: 0, name: '' } };

let projectId: string;
let otherProjectId: string;
let otherChat: string;
let firstRunId = 0;

function chatWithMessage(project: string): string {
	const now = new Date().toISOString();
	const id = sessionQueries.create({ project_id: project, engine: 'claude-code', started_at: now } as never).id;
	const message = {
		type: 'assistant', createdAt: now, messageId: '', sessionId: `engine-${crypto.randomUUID()}`, stopReason: null, usage: null,
		parent: { messageId: null, sessionId: null, toolUseId: null }, engine, content: [{ type: 'text', text: 'z'.repeat(20_000) }]
	} as unknown as UnifiedMessage;
	const row = messageQueries.create({ session_id: id, message });
	sessionQueries.updateHead(id, row.id);
	sessionQueries.updateOnMessage(id, { messageType: 'assistant', timestamp: now });
	return id;
}

function emptyChat(project: string, startedAgoMs: number): string {
	return sessionQueries.create({
		project_id: project, engine: 'claude-code', started_at: new Date(Date.now() - startedAgoMs).toISOString()
	} as never).id;
}

beforeAll(async () => {
	await initializeDatabase();
	const now = new Date().toISOString();
	const make = (name: string) => projectQueries.create({ name, path: `/tmp/${name}-${crypto.randomUUID()}`, created_at: now, last_opened_at: now } as never).id;
	projectId = make('chat-actions');
	otherProjectId = make('chat-actions-other');
	otherChat = chatWithMessage(otherProjectId);
	const last = getDatabase().prepare('SELECT MAX(id) AS id FROM storage_cleanup_runs').get() as { id: number | null };
	firstRunId = (last.id ?? 0) + 1;
});

afterAll(() => {
	for (const id of [projectId, otherProjectId]) {
		sessionQueries.deleteAllByProjectId(id);
		projectQueries.deleteProject(id);
	}
	getDatabase().prepare('DELETE FROM storage_cleanup_runs WHERE id >= ?').run(firstRunId);
	closeDatabase();
});

describe('chat cleanups', () => {
	it('deletes exactly the named chat', async () => {
		const keep = chatWithMessage(projectId);
		const drop = chatWithMessage(projectId);
		const result = await runCleanup({ action: 'delete-old-chats', sessionIds: [drop] }, 'manual');
		expect(result.errors).toEqual([]);
		expect(result.items).toBe(1);
		expect(result.freedBytes).toBeGreaterThanOrEqual(0);
		expect(sessionQueries.getById(drop)).toBeNull();
		expect(sessionQueries.getById(keep)).not.toBeNull();
	});

	it('prices and deletes every chat of one project, and no other project’s', async () => {
		chatWithMessage(projectId);
		const estimate = await estimateCleanup({ action: 'delete-all-chats', projectId });
		const before = sessionQueries.getByProjectId(projectId).length;
		expect(estimate.items).toBe(before);
		expect(estimate.bytes).toBeGreaterThan(0);

		const result = await runCleanup({ action: 'delete-all-chats', projectId }, 'manual');
		expect(result.errors).toEqual([]);
		expect(result.items).toBe(before);
		expect(sessionQueries.getByProjectId(projectId)).toEqual([]);
		expect(sessionQueries.getById(otherChat)).not.toBeNull();
	});

	it('removes empty chats older than a day and keeps a new one', async () => {
		const old = emptyChat(projectId, 3 * DAY);
		const fresh = emptyChat(projectId, 60_000);
		const result = await runCleanup({ action: 'empty-chats', projectId }, 'manual');
		expect(result.errors).toEqual([]);
		expect(sessionQueries.getById(old)).toBeNull();
		expect(sessionQueries.getById(fresh)).not.toBeNull();
		expect(sessionQueries.getById(otherChat)).not.toBeNull();
	});

	it('slims a named chat and says what only compacting returns', async () => {
		const chat = chatWithMessage(projectId);
		const result = await runCleanup({ action: 'slim-old-chats', sessionIds: [chat] }, 'manual');
		expect(result.errors).toEqual([]);
		expect(result.items).toBe(1);
		expect(sessionQueries.getById(chat)?.slimmed_at).toBeTruthy();
		// Either the database gave the pages back (incremental mode) or it says how
		// much is waiting for a compaction — never a made-up "freed".
		expect(result.compactableBytes === undefined || result.compactableBytes > 0).toBe(true);
	});
});

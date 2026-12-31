/**
 * Codex and Grok Build report a turn's usage once, at its end, and it is then
 * written onto the messages already saved. Only the usage may change: writing
 * the engine's copy back replaced the saved id, and the chat could no longer be
 * paged back past that message.
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { initializeDatabase, closeDatabase } from '../database/index';
import { projectQueries, sessionQueries, messageQueries } from '../database/queries';
import { streamManager } from './stream-manager';
import type { UnifiedMessage } from '$shared/types/unified';

beforeAll(async () => { await initializeDatabase(); });
afterAll(() => closeDatabase());

describe('usage backfill', () => {
	it('adds the usage and leaves the rest of the saved message alone', () => {
		const now = new Date().toISOString();
		const projectId = projectQueries.create({ name: 'usage-backfill', path: `/tmp/usage-backfill-${crypto.randomUUID()}`, created_at: now, last_opened_at: now }).id;
		const sessionId = sessionQueries.create({ project_id: projectId, title: 'x', started_at: now } as Parameters<typeof sessionQueries.create>[0]).id;
		try {
			const message = { type: 'assistant', messageId: 'item_1', createdAt: now, parent: { messageId: null, toolUseId: null }, content: [{ type: 'text', text: 'hi' }], usage: null } as unknown as UnifiedMessage;
			const row = messageQueries.create({ session_id: sessionId, message });
			const usage = { inputTokens: 5, outputTokens: 7 };
			(streamManager as unknown as { backfillUsageForStream(stream: unknown, usage: unknown): void })
				.backfillUsageForStream({ streamId: 'none', messages: [{ message, message_id: row.id }], eventSeq: 0 }, usage);

			const saved = JSON.parse(messageQueries.getById(row.id)!.data);
			expect(saved.messageId).toBe(row.id);
			expect(saved.usage).toEqual(usage);
			expect(saved.content).toEqual([{ type: 'text', text: 'hi' }]);
		} finally {
			messageQueries.deleteBySessionId(sessionId);
			sessionQueries.deleteAllByProjectId(projectId);
			projectQueries.deleteProject(projectId);
		}
	});
});

/**
 * Recording turns into the ledger: running totals turned into a turn's share,
 * the fallback for sessions older than tracking, and the history backfill.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { closeDatabase, getDatabase, initializeDatabase } from '$backend/database';
import { messageQueries, projectQueries, sessionQueries } from '$backend/database/queries';
import type { TurnBilling, UnifiedMessage } from '$shared/types/unified';
import type { UsageEntry } from '$shared/types/usage';
import { usageService } from './service';
import { getBreakdown, getSessionTotals } from './ledger';
import { backfillChatSession } from './backfill';
import { setPriceTableForTesting, buildPriceTable } from './pricing';

let projectId: string;
const chatIds: string[] = [];
const sessionKeys: string[] = [];

function newChat(): string {
	const id = sessionQueries.create({ project_id: projectId, engine: 'claude-code', started_at: new Date().toISOString() } as never).id;
	chatIds.push(id);
	return id;
}

function key(): string {
	const k = `test-session-${crypto.randomUUID()}`;
	sessionKeys.push(k);
	return k;
}

function entry(model: string, input: number, output: number, costUsd: number | null): UsageEntry {
	return { model, inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, requests: 0, costUsd };
}

function record(chatSessionId: string, billing: TurnBilling, sessionKey: string, resumedFrom: string | null, resumedFromPoint = false): void {
	usageService.recordTurn({
		engine: 'claude-code',
		provider: 'anthropic',
		accountId: null,
		accountName: null,
		projectId,
		chatSessionId,
		billing,
		sessionKey,
		resumedFrom,
		resumedFromPoint,
	});
}

beforeAll(async () => {
	await initializeDatabase();
	setPriceTableForTesting(buildPriceTable({
		anthropic: { id: 'anthropic', models: { 'claude-test-1': { id: 'claude-test-1', cost: { input: 1, output: 2 } } } },
	}));
	projectId = projectQueries.create({ name: 'usage-ledger', path: `/tmp/usage-ledger-${crypto.randomUUID()}`, created_at: new Date().toISOString(), last_opened_at: new Date().toISOString() } as never).id;
});

afterAll(() => {
	const db = getDatabase();
	for (const id of chatIds) db.prepare(`DELETE FROM usage_records WHERE chat_session_id = ?`).run(id);
	for (const k of sessionKeys) db.prepare(`DELETE FROM usage_session_totals WHERE session_key = ?`).run(k);
	sessionQueries.deleteAllByProjectId(projectId);
	projectQueries.deleteProject(projectId);
	setPriceTableForTesting(null);
	closeDatabase();
});

describe('usageService.recordTurn', () => {
	test('session-scoped totals become per-turn spend across resumes', () => {
		const chat = newChat();
		const s1 = key();
		const s2 = key();
		record(chat, { scope: 'session', entries: [entry('claude-test-1', 100, 10, 0.5)] }, s1, null);
		record(chat, { scope: 'session', entries: [entry('claude-test-1', 250, 30, 0.8)] }, s2, s1);

		const totals = getSessionTotals(chat);
		expect(totals.turns).toBe(2);
		expect(totals.inputTokens).toBe(250);
		expect(totals.outputTokens).toBe(30);
		expect(totals.costUsd).toBeCloseTo(0.8, 8);
	});

	test('a session older than tracking is charged only for its own calls', () => {
		const chat = newChat();
		record(chat, {
			scope: 'session',
			entries: [entry('claude-test-1', 90_000, 9000, 4)],
			turnOnly: [entry('claude-test-1', 100, 10, null)],
		}, key(), `never-recorded-${crypto.randomUUID()}`);

		const totals = getSessionTotals(chat);
		expect(totals.inputTokens).toBe(100);
		// No engine figure for the turn's own calls → priced from the list.
		expect(totals.costUsd).toBeCloseTo((100 * 1 + 10 * 2) / 1e6, 10);
		expect(totals.estimatedCostUsd).toBeCloseTo(totals.costUsd, 10);
	});

	test('resuming from a point inside a session does not trust its totals', () => {
		const chat = newChat();
		const s1 = key();
		record(chat, { scope: 'session', entries: [entry('claude-test-1', 1000, 100, 1)] }, s1, null);
		record(chat, {
			scope: 'session',
			entries: [entry('claude-test-1', 1500, 150, 1.5)],
			turnOnly: [entry('claude-test-1', 20, 2, null)],
		}, key(), s1, true);
		expect(getSessionTotals(chat).inputTokens).toBe(1020);
	});

	test('turn-scoped billing is recorded as is, and grouped by model', () => {
		const chat = newChat();
		record(chat, { scope: 'turn', entries: [entry('claude-test-1', 10, 1, 0.01), entry('other-model', 5, 5, 0.02)] }, key(), null);
		const rows = getBreakdown({ from: '2000-01-01', to: '2100-01-01', chatSessionId: chat }, 'model', 0);
		expect(rows.map(r => r.key).sort()).toEqual(['claude-test-1', 'other-model']);
	});
});

describe('backfillChatSession', () => {
	const engineMeta = { type: 'claude-code', provider: 'anthropic', model: { id: 'claude-test-1', name: 'Claude Test' }, account: { id: 0, name: '' } };
	const assistant = (usage: object | null, sessionId = 'sdk-1') => ({
		type: 'assistant',
		createdAt: '2026-01-01T00:00:00.000Z',
		messageId: crypto.randomUUID(),
		sessionId,
		parent: { messageId: null, sessionId: null, toolUseId: null },
		engine: engineMeta,
		content: [{ type: 'text', text: 'x' }],
		stopReason: null,
		usage,
	}) as unknown as UnifiedMessage;

	test('one call saved as several messages counts once, and a rerun does not double it', () => {
		const chat = newChat();
		const usage = { inputTokens: 3, outputTokens: 7, cacheCreationInputTokens: 100, cacheReadInputTokens: 200 };
		messageQueries.create({ session_id: chat, message: assistant(usage), timestamp: '2026-01-01T00:00:00.000Z' });
		messageQueries.create({ session_id: chat, message: assistant(usage), timestamp: '2026-01-01T00:00:01.000Z' });
		messageQueries.create({ session_id: chat, message: assistant({ ...usage, outputTokens: 9 }), timestamp: '2026-01-01T00:00:02.000Z' });
		messageQueries.create({ session_id: chat, message: assistant(null), timestamp: '2026-01-01T00:00:03.000Z' });

		const cutoff = '2099-01-01T00:00:00.000Z';
		expect(backfillChatSession(chat, projectId, cutoff)).toBe(2);
		backfillChatSession(chat, projectId, cutoff);

		const totals = getSessionTotals(chat);
		expect(totals.turns).toBe(2);
		expect(totals.outputTokens).toBe(16);
		expect(totals.cacheReadTokens).toBe(400);
		expect(totals.estimatedCostUsd).toBeCloseTo(totals.costUsd, 10);
	});

	test('messages after the cutoff are left to live recording', () => {
		const chat = newChat();
		messageQueries.create({ session_id: chat, message: assistant({ inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }), timestamp: '2026-06-01T00:00:00.000Z' });
		expect(backfillChatSession(chat, projectId, '2026-05-01T00:00:00.000Z')).toBe(0);
	});
});

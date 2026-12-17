import { describe, expect, test } from 'bun:test';
import type { AccountQuota, QuotaWindow, UsageBudgetStatus } from '$shared/types/usage';
import { accountWindows, budgetWindow, formatResetIn, pickAccountQuota, tightestWindow, windowUsedPercent } from './quota';

function win(id: string, over: Partial<QuotaWindow> = {}): QuotaWindow {
	return { id, label: id, windowSeconds: null, usedPercent: null, used: null, limit: null, unit: 'percent', resetsAt: null, ...over };
}

function budget(over: Partial<UsageBudgetStatus> = {}): UsageBudgetStatus {
	return {
		id: 1, scope: 'global', scopeValue: null, period: 'monthly', limitUsd: 10, createdAt: '', label: 'Monthly',
		spentUsd: 5, usedPercent: 50, periodStart: '', resetsAt: '2026-12-31T00:00:00.000Z', ...over
	};
}

function quota(over: Partial<AccountQuota> = {}): AccountQuota {
	return {
		engine: 'claude-code', accountId: 1, accountName: 'Work', isActive: false, provider: 'anthropic', providerLabel: 'Anthropic',
		billingKind: 'subscription', auth: 'oauth', identityKey: 'k', snapshot: null, budgets: [], ...over
	};
}

describe('windowUsedPercent', () => {
	test('prefers the reported percent, falls back to used / limit', () => {
		expect(windowUsedPercent(win('a', { usedPercent: 40 }))).toBe(40);
		expect(windowUsedPercent(win('a', { used: 30, limit: 120 }))).toBe(25);
		expect(windowUsedPercent(win('a', { used: 30 }))).toBeNull();
		expect(windowUsedPercent(win('a', { unlimited: true, usedPercent: 90 }))).toBe(0);
	});
});

describe('tightestWindow', () => {
	test('picks the most used window and skips unlimited or unknown ones', () => {
		const windows = [win('a', { usedPercent: 20 }), win('b', { usedPercent: 80 }), win('c', { unlimited: true }), win('d')];
		expect(tightestWindow(windows)?.id).toBe('b');
		expect(tightestWindow([win('d')])).toBeNull();
	});
});

describe('budgetWindow / accountWindows', () => {
	test('a spent budget reads as an exhausted window capped at 100%', () => {
		const w = budgetWindow(budget({ usedPercent: 130, spentUsd: 13 }));
		expect(w).toMatchObject({ id: 'budget-1', label: 'Budget: Monthly', usedPercent: 100, used: 13, limit: 10, unit: 'usd', exhausted: true });
		expect(budgetWindow(budget()).exhausted).toBeUndefined();
	});

	test('lists provider windows before budgets, and budgets alone without a snapshot', () => {
		expect(accountWindows(quota({ budgets: [budget()] })).map(w => w.id)).toEqual(['budget-1']);
		const snapshot = {
			identityKey: 'k', source: 'claude', sourceLabel: 'Claude', plan: null, accountLabel: null, windows: [win('five_hour')],
			balances: [], stats: [], warning: null, status: 'ok' as const, message: null, fetchedAt: ''
		};
		expect(accountWindows(quota({ snapshot, budgets: [budget()] })).map(w => w.id)).toEqual(['five_hour', 'budget-1']);
	});
});

describe('pickAccountQuota', () => {
	const quotas = [
		quota({ accountId: 1, provider: 'anthropic' }),
		quota({ accountId: 2, provider: 'openrouter', isActive: true }),
		quota({ accountId: 3, provider: 'anthropic', isActive: true }),
		quota({ engine: 'codex', accountId: 4, isActive: true })
	];

	test('a chosen account wins, and a missing one is not swapped for another', () => {
		expect(pickAccountQuota(quotas, 'claude-code', 1, 'anthropic')?.accountId).toBe(1);
		expect(pickAccountQuota(quotas, 'claude-code', 99, 'anthropic')).toBeNull();
	});

	test('without a choice, the active account on the same provider comes first', () => {
		expect(pickAccountQuota(quotas, 'claude-code', null, 'anthropic')?.accountId).toBe(3);
		expect(pickAccountQuota(quotas, 'claude-code', null, 'other')?.accountId).toBe(2);
		expect(pickAccountQuota(quotas, 'grok-build', null, '')).toBeNull();
	});
});

describe('formatResetIn', () => {
	const now = Date.parse('2026-12-08T00:00:00.000Z');
	test('counts down in minutes, hours and days', () => {
		expect(formatResetIn(null, now)).toBeNull();
		expect(formatResetIn('not a date', now)).toBeNull();
		expect(formatResetIn('2026-12-07T23:00:00.000Z', now)).toBe('now');
		expect(formatResetIn('2026-12-08T00:45:00.000Z', now)).toBe('in 45m');
		expect(formatResetIn('2026-12-08T02:05:00.000Z', now)).toBe('in 2h 5m');
		expect(formatResetIn('2026-12-10T03:00:00.000Z', now)).toBe('in 2d 3h');
	});
});

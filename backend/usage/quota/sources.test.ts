/**
 * Quota parsers, fed with real responses (recorded from live accounts with
 * identities removed) or, for providers without an account to record from,
 * the response shapes 9router reads.
 */

import { describe, expect, test } from 'bun:test';
import {
	parseChatGptUsage,
	parseClaudeUsage,
	parseCopilotUser,
	parseDeepSeekBalance,
	parseKimiUsage,
	parseMiniMaxRemains,
	parseOllama,
	parseOpenCodePlan,
	parseOpenRouterKey,
	parseZaiQuota,
	toIso,
	windowLabel
} from './sources';

describe('windowLabel', () => {
	test('names the common windows', () => {
		expect(windowLabel(18000)).toBe('Session (5h)');
		expect(windowLabel(86400)).toBe('Daily');
		expect(windowLabel(604800)).toBe('Weekly');
		expect(windowLabel(2592000)).toBe('Monthly');
		expect(windowLabel(3 * 3600)).toBe('3-hour');
		expect(windowLabel(null)).toBe('Limit');
	});
});

describe('toIso', () => {
	test('reads seconds, milliseconds and ISO strings alike', () => {
		expect(toIso(1798998225)).toBe('2027-01-03T17:43:45.000Z');
		expect(toIso(1798998225000)).toBe('2027-01-03T17:43:45.000Z');
		expect(toIso('2027-01-01T00:00:00Z')).toBe('2027-01-01T00:00:00.000Z');
		expect(toIso(0)).toBeNull();
		expect(toIso('')).toBeNull();
	});
});

describe('parseClaudeUsage', () => {
	test('session, weekly and per-model weekly windows', () => {
		const { windows } = parseClaudeUsage({
			five_hour: { utilization: 37, resets_at: '2026-12-05T10:00:00Z' },
			seven_day: { utilization: 41, resets_at: '2026-12-08T00:00:00Z' },
			seven_day_opus: { utilization: 12, resets_at: '2026-12-08T00:00:00Z' },
			seven_day_sonnet: null,
			limits: [{ kind: 'weekly_scoped', percent: 64, resets_at: '2026-12-08T00:00:00Z', scope: { model: { display_name: 'Fable' } } }],
			extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234 },
		});
		expect(windows.map(w => [w.id, w.label, w.usedPercent])).toEqual([
			['five_hour', 'Session (5h)', 37],
			['seven_day', 'Weekly', 41],
			['seven_day_opus', 'Weekly · Opus', 12],
			['weekly_fable', 'Weekly · Fable', 64],
			['extra_usage', 'Extra usage', 24.68],
		]);
		const extra = windows.find(w => w.id === 'extra_usage')!;
		expect(extra.used).toBeCloseTo(12.34, 6);
		expect(extra.limit).toBe(50);
		expect(extra.unit).toBe('usd');
	});

	test('a disabled extra-usage block adds nothing', () => {
		expect(parseClaudeUsage({ extra_usage: { is_enabled: false, monthly_limit: 5000 } }).windows).toEqual([]);
	});
});

describe('parseChatGptUsage', () => {
	test('a free account (recorded): one monthly window', () => {
		const { windows, balances } = parseChatGptUsage({
			plan_type: 'free',
			rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: { used_percent: 0, limit_window_seconds: 2592000, reset_after_seconds: 2589296, reset_at: 1798998225 },
				secondary_window: null,
			},
			code_review_rate_limit: null,
			additional_rate_limits: null,
			credits: { has_credits: false, unlimited: false, balance: null },
		});
		expect(windows).toEqual([{
			id: 'primary', label: 'Monthly', windowSeconds: 2592000, usedPercent: 0, used: null, limit: null,
			unit: 'percent', resetsAt: '2027-01-03T17:43:45.000Z',
		}]);
		expect(balances).toEqual([]);
	});

	test('a paid account: 5-hour + weekly, per-model limits, code review and credits', () => {
		const { windows, balances } = parseChatGptUsage({
			rate_limit: {
				limit_reached: true,
				primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_at: 1798998225 },
				secondary_window: { used_percent: 55, limit_window_seconds: 604800, reset_at: 1799500000 },
			},
			additional_rate_limits: [{ limit_name: 'gpt_5_3_codex_spark', rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: 1798998225 } } }],
			code_review_rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: 604800, reset_at: 1799500000 } },
			credits: { has_credits: true, balance: '12.5' },
		});
		expect(windows.map(w => [w.label, w.usedPercent, w.exhausted ?? false])).toEqual([
			['Session (5h)', 100, true],
			['Weekly', 55, false],
			['Gpt 5 3 Codex Spark · Session (5h)', 10, false],
			['Code review · Weekly', 3, false],
		]);
		expect(balances).toEqual([{ id: 'credits', label: 'Credits', amount: 12.5, currency: 'credits' }]);
	});
});

describe('parseCopilotUser', () => {
	test('Copilot Free (recorded): chat and completions; premium requests not in the plan', () => {
		const { windows } = parseCopilotUser({
			copilot_plan: 'individual',
			access_type_sku: 'free_limited_copilot',
			quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
			quota_snapshots: {
				chat: { percent_remaining: 99.9, quota_remaining: 199.8, unlimited: false, remaining: 199, entitlement: 200 },
				completions: { percent_remaining: 100, quota_remaining: 2000, unlimited: false, remaining: 2000, entitlement: 2000 },
				premium_interactions: { percent_remaining: 0, quota_remaining: 0, unlimited: false, remaining: 0, entitlement: 0 },
			},
		});
		expect(windows.map(w => [w.id, w.used, w.limit])).toEqual([['chat', 1, 200], ['completions', 0, 2000]]);
		expect(windows[0]!.usedPercent).toBeCloseTo(0.1, 6);
		expect(windows[0]!.resetsAt).toBe('2027-01-01T00:00:00.000Z');
	});

	test('an unlimited entitlement shows as unlimited, never as 0%', () => {
		const { windows } = parseCopilotUser({ quota_snapshots: { premium_interactions: { unlimited: true, entitlement: 0 } } });
		expect(windows[0]).toMatchObject({ id: 'premium_interactions', unlimited: true, usedPercent: null });
	});

	test('the older monthly_quotas shape counts what is left', () => {
		const { windows } = parseCopilotUser({ monthly_quotas: { chat: 50 }, limited_user_quotas: { chat: 20 }, limited_user_reset_date: '2027-01-01' });
		expect(windows[0]).toMatchObject({ id: 'chat', used: 30, limit: 50 });
	});
});

describe('parseOpenRouterKey', () => {
	test('a free-tier key (recorded): daily free-model requests, no balance without purchased credits', () => {
		const { windows, balances } = parseOpenRouterKey(
			{ limit: null, limit_reset: null, limit_remaining: null, usage: 0.177, is_free_tier: true, free_model_daily_requests: { used: 2, limit: 50, remaining: 48 } },
			{ total_credits: 0, total_usage: 0.177 }
		);
		expect(windows).toHaveLength(1);
		expect(windows[0]).toMatchObject({ id: 'free_daily', used: 2, limit: 50, unit: 'requests', windowSeconds: 86400 });
		expect(balances).toEqual([]);
	});

	test('a key with a monthly limit and an account with credits', () => {
		const { windows, balances } = parseOpenRouterKey(
			{ limit: 20, limit_reset: 'monthly', limit_remaining: 15, usage: 5 },
			{ total_credits: 25, total_usage: 7.5 }
		);
		expect(windows[0]).toMatchObject({ id: 'key_limit', label: 'Key limit · Monthly', used: 5, limit: 20, unit: 'usd', usedPercent: 25 });
		expect(balances).toEqual([{ id: 'credits', label: 'Credits', amount: 17.5, currency: 'USD' }]);
	});
});

describe('parseOllama', () => {
	test('a free account out of credit (recorded): balances, last 7 days, and a warning', () => {
		const result = parseOllama(
			{ included: { balance_usd: 0, allowance_usd: 0, period: { from: '2026-11-10T04:21:30Z', until: '2026-12-10T04:21:30Z' } }, purchased: { balance_usd: 0 } },
			{ range: '7d', totals: { request_count: 0, usage_usd: 0 } }
		);
		expect(result.windows).toEqual([]);
		expect(result.balances).toEqual([
			{ id: 'included', label: 'Included credit', amount: 0, currency: 'USD', renewsAt: '2026-12-10T04:21:30.000Z', of: 0 },
			{ id: 'purchased', label: 'Purchased credit', amount: 0, currency: 'USD' },
		]);
		expect(result.stats).toEqual([{ label: 'Last 7 days', value: '0 requests, $0.00' }]);
		expect(result.warning).toContain('No credit left');
	});

	test('a plan with an allowance: the included credit is a monthly window', () => {
		const result = parseOllama(
			{ included: { balance_usd: 15, allowance_usd: 20, period: { until: '2026-12-10T00:00:00Z' } }, purchased: { balance_usd: 3 } },
			{ totals: { request_count: 12, usage_usd: 5 } }
		);
		expect(result.windows.map(w => [w.id, w.usedPercent])).toEqual([['included', 25]]);
		expect(result.balances).toEqual([{ id: 'purchased', label: 'Purchased credit', amount: 3, currency: 'USD' }]);
		expect(result.warning).toBeNull();
	});

	test('a legacy plan: session and weekly windows', () => {
		const result = parseOllama(
			{ included: { session: { remaining_percent: 75, resets_at: '2026-12-05T10:00:00Z' }, weekly: { remaining_percent: 50, resets_at: '2026-12-08T00:00:00Z' } }, purchased: { balance_usd: 0 } },
			null
		);
		expect(result.windows.map(w => [w.id, w.usedPercent])).toEqual([['session', 25], ['weekly', 50]]);
		expect(result.warning).toBeNull();
	});
});

describe('balance-only and coding-plan providers', () => {
	test('DeepSeek balances per currency', () => {
		expect(parseDeepSeekBalance({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '4.20' }, { currency: 'CNY', total_balance: '10' }] }))
			.toEqual([
				{ id: 'balance_USD', label: 'Balance', amount: 4.2, currency: 'USD' },
				{ id: 'balance_CNY', label: 'Balance', amount: 10, currency: 'CNY' },
			]);
	});

	test('Kimi: weekly usage and the rolling rate limit', () => {
		const { windows, plan } = parseKimiUsage({
			user: { membership: { level: 'LEVEL_INTERMEDIATE' } },
			usage: { limit: '100', used: '30', remaining: '70', resetTime: '2026-12-08T00:00:00Z' },
			limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '20', remaining: '5', resetTime: '2026-12-05T10:00:00Z' } }],
		});
		expect(plan).toBe('Allegretto');
		expect(windows.map(w => [w.label, w.used, w.limit])).toEqual([['Weekly', 30, 100], ['Session (5h)', 15, 20]]);
	});

	test('Z.ai: 5-hour token window and weekly window', () => {
		const { windows, plan } = parseZaiQuota({ data: { level: 'pro', limits: [
			{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 42, nextResetTime: 1798998225000 },
			{ type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 10, nextResetTime: 1799500000000 },
			{ type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 3 },
		] } });
		expect(plan).toBe('Pro');
		expect(windows.map(w => [w.label, w.usedPercent])).toEqual([['Session (5h)', 42], ['Weekly', 10]]);
	});

	test('MiniMax: the coding-plan endpoint counts what is left', () => {
		const windows = parseMiniMaxRemains({ model_remains: [{
			model_name: 'MiniMax-M*',
			current_interval_total_count: 300, current_interval_usage_count: 240, remains_time: 3_600_000,
			current_weekly_total_count: 3000, current_weekly_usage_count: 2900,
		}] }, true, Date.parse('2026-12-05T00:00:00Z'));
		expect(windows.map(w => [w.label, w.used, w.limit])).toEqual([['M-series · Session (5h)', 60, 300], ['M-series · Weekly', 100, 3000]]);
		expect(windows[0]!.resetsAt).toBe('2026-12-05T01:00:00.000Z');
	});

	test('MiniMax: percent-only buckets', () => {
		const windows = parseMiniMaxRemains({ model_remains: [{ model_name: 'general', current_interval_remaining_percent: 80 }] }, false);
		expect(windows[0]).toMatchObject({ label: 'M-series · Session (5h)', usedPercent: 20, unit: 'percent' });
	});

	test('OpenCode Zen / Go: rolling, weekly and monthly percents', () => {
		const windows = parseOpenCodePlan({ usage: { rolling: { percent: '12.5', resetsAt: '2026-12-05T05:00:00Z' }, weekly: { percent: 40 }, monthly: {} } });
		expect(windows.map(w => [w.id, w.usedPercent])).toEqual([['rolling', 12.5], ['weekly', 40]]);
	});
});

/**
 * Which reader answers for which provider id, across the spellings the
 * engines use, and what a balance response is read as when no doc spells
 * its shape out.
 */

import { describe, expect, test } from 'bun:test';
import { NO_QUOTA_API, quotaSourceFor, sourceLabel } from './registry';
import { guessBalance } from './balance-readers';
import { parseKimiUsage } from './sources';

describe('quotaSourceFor', () => {
	test('one service under every engine spelling reads the same way', () => {
		for (const id of ['moonshot', 'moonshotai', 'moonshotai-cn']) expect(quotaSourceFor(id, 'api_key')).toBe('moonshot');
		for (const id of ['kimi-for-coding', 'kimi-coding', 'kimi-code-plan-cn', 'kimi-code-plan-global']) expect(quotaSourceFor(id, 'api_key')).toBe('kimi-coding');
		for (const id of ['vercel', 'vercel-ai-gateway']) expect(quotaSourceFor(id, 'api_key')).toBe('vercel');
		for (const id of ['novita', 'novita-ai']) expect(quotaSourceFor(id, 'api_key')).toBe('novita');
	});

	test('a coding plan and pay-as-you-go on the same service read different routes', () => {
		expect(quotaSourceFor('zai-coding-plan', 'api_key')).toBe('zai');
		expect(quotaSourceFor('zai', 'api_key')).toBe('zai-balance');
		expect(quotaSourceFor('zhipuai', 'api_key')).toBe('zhipu-balance');
	});

	test('sign-ins read the subscription, keys read the key', () => {
		expect(quotaSourceFor('openai-codex', 'oauth')).toBe('chatgpt');
		expect(quotaSourceFor('anthropic', 'oauth')).toBe('claude');
		expect(quotaSourceFor('anthropic', 'api_key')).toBe('none');
		expect(quotaSourceFor('cline', 'oauth')).toBe('cline');
	});

	test('protocol families get a reader per provider', () => {
		expect(quotaSourceFor('infersia', 'api_key')).toBe('orc:infersia');
		expect(quotaSourceFor('aihubmix', 'api_key')).toBe('billing:aihubmix');
		expect(quotaSourceFor('moneo', 'api_key')).toBe('balance:moneo');
		expect(sourceLabel('billing:aihubmix')).toBe('AIHubMix');
	});

	test('providers without an API say why instead of being guessed at', () => {
		expect(quotaSourceFor('groq', 'api_key')).toBe('none');
		expect(NO_QUOTA_API.groq).toContain('per model');
		expect(NO_QUOTA_API.ollama).toContain('your own machine');
		expect(NO_QUOTA_API.opencode).toContain('Zen');
	});
});

describe('guessBalance', () => {
	test('reads the documented ai& shape: a decimal string and a lower-case currency', () => {
		expect(guessBalance({ balance: ' 42.75000000 ', currency: 'usd' })).toEqual({ amount: 42.75, currency: 'USD' });
	});

	test('prefers what is available over the gross balance, and looks under data', () => {
		expect(guessBalance({ data: { balance: 10, available_balance: 7 } })).toEqual({ amount: 7, currency: 'USD' });
	});

	test('Kunavo reports both the wallet and what remains after holds', () => {
		expect(guessBalance({ balance_usd: 12.5, reserved_usd: 3.06, available_usd: 9.44 })).toEqual({ amount: 9.44, currency: 'USD' });
		expect(guessBalance({ balance_usd: 10, reserved_usd: 10, available_usd: 0 })).toEqual({ amount: 0, currency: 'USD' });
		expect(guessBalance({ balance_usd: 10 })).toEqual({ amount: 10, currency: 'USD' });
	});

	test('converts cents and micro units', () => {
		expect(guessBalance({ available_cents: 1250 })).toEqual({ amount: 12.5, currency: 'USD' });
		expect(guessBalance({ balance_micro: 12_340_000, currency: 'USD' })).toEqual({ amount: 12.34, currency: 'USD' });
	});

	test('nothing balance-like is nothing, not zero', () => {
		expect(guessBalance({ ok: true, user: 'x' })).toBeNull();
	});
});

describe('parseKimiUsage (ratio-only plans)', () => {
	test('5-hour, weekly and both monthly buckets', () => {
		const { windows } = parseKimiUsage({ usages: {
			limit_5h: { used_ratio: 0.25, reset_time: '2026-12-06T05:00:00Z' },
			limit_7d: { used_ratio: '0.5' },
			limit_month_total: { used_ratio: 0.1 },
			limit_month_code: { used_ratio: 0.2 },
		} });
		expect(windows.map(w => [w.label, w.usedPercent])).toEqual([
			['Session (5h)', 25], ['Weekly', 50], ['Monthly', 10], ['Monthly · Coding', 20],
		]);
	});

	test('a count window already given is not repeated from the ratios', () => {
		const { windows } = parseKimiUsage({ usage: { limit: 100, remaining: 70 }, usages: { limit_7d: { used_ratio: 0.9 } } });
		expect(windows.filter(w => w.label === 'Weekly')).toHaveLength(1);
		expect(windows[0]!.used).toBe(30);
	});
});

/**
 * Pricing a turn from the model list: which price a model gets, how the
 * prompt-size tier is chosen, and when the engine's own figure wins.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import type { UsageEntry } from '$shared/types/usage';
import { buildPriceTable, costAtPrice, findModelPrice, normalizeModelId, setPriceTableForTesting, settleCost } from './pricing';

const table = buildPriceTable({
	anthropic: {
		id: 'anthropic',
		models: {
			'claude-sonnet-5-5': { id: 'claude-sonnet-5-5', release_date: '2026-09-01', cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } },
			'claude-opus-4-7': { id: 'claude-opus-4-7', release_date: '2026-03-01', cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 } },
			'claude-opus-5-5': { id: 'claude-opus-5-5', release_date: '2026-10-01', cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 } },
			'claude-haiku-4-5': { id: 'claude-haiku-4-5', release_date: '2025-10-01', cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 } },
		},
	},
	openai: {
		id: 'openai',
		models: {
			'gpt-5.5': { id: 'gpt-5.5', cost: { input: 5, output: 30, cache_read: 0.5, tiers: [{ input: 10, output: 45, cache_read: 1, tier: { type: 'context', size: 272000 } }] } },
		},
	},
	'github-copilot': {
		id: 'github-copilot',
		models: {
			'claude-haiku-4.5': { id: 'claude-haiku-4.5', cost: { input: 0, output: 0 } },
		},
	},
	opencode: {
		id: 'opencode',
		models: {
			'deepseek-v4-flash-free': { id: 'deepseek-v4-flash-free', cost: { input: 0, output: 0, cache_read: 0 } },
		},
	},
	openrouter: {
		id: 'openrouter',
		models: {
			'anthropic/claude-sonnet-5.5': { id: 'anthropic/claude-sonnet-5.5', cost: { input: 2, output: 10 } },
		},
	},
}, '2026-12-05T00:00:00.000Z');

setPriceTableForTesting(table);
afterAll(() => setPriceTableForTesting(null));

function entry(partial: Partial<UsageEntry>): UsageEntry {
	return {
		model: 'claude-sonnet-5-5', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
		reasoningTokens: 0, requests: 1, costUsd: null, ...partial,
	};
}

describe('normalizeModelId', () => {
	test('dots, date suffixes and display names land on one key', () => {
		expect(normalizeModelId('claude-haiku-4.5-20251001')).toBe('claude-haiku-4-5');
		expect(normalizeModelId('Claude Sonnet 5.5')).toBe('claude-sonnet-5-5');
		expect(normalizeModelId('gpt-5.5-latest')).toBe('gpt-5-5');
	});
});

describe('findModelPrice', () => {
	test('exact provider + model first', () => {
		expect(findModelPrice('anthropic', 'claude-opus-4-7')?.i).toBe(5);
	});

	test('a display name or dotted id still finds the model', () => {
		expect(findModelPrice('anthropic', 'Claude Sonnet 5.5')?.i).toBe(2);
		expect(findModelPrice('anthropic', 'claude-haiku-4.5')?.i).toBe(1);
	});

	test('a Claude Code family alias is the newest model of that family', () => {
		expect(findModelPrice('anthropic', 'opus')?.i).toBe(4);
	});

	test('a router id with a vendor prefix prices under the router, then the maker', () => {
		expect(findModelPrice('openrouter', 'anthropic/claude-sonnet-5.5')?.i).toBe(2);
		expect(findModelPrice('vikey', 'anthropic/claude-sonnet-5.5')?.i).toBe(2);
	});

	test('a ChatGPT sign-in prices at OpenAI list price', () => {
		expect(findModelPrice('openai-codex', 'gpt-5.5')?.i).toBe(5);
	});

	test('an unknown model has no price', () => {
		expect(findModelPrice('ollama-cloud', 'qwen3-vl:235b-instruct')).toBeNull();
	});
});

describe('costAtPrice', () => {
	test('cache reads and writes are priced at their own rates', () => {
		const price = findModelPrice('anthropic', 'claude-sonnet-5-5')!;
		const usd = costAtPrice(entry({ inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }), price);
		expect(usd).toBeCloseTo(2 + 10 + 0.1 + 2.5, 6);
	});

	test('the long-context tier applies when the average call passed it', () => {
		const price = findModelPrice('openai', 'gpt-5.5')!;
		const short = costAtPrice(entry({ model: 'gpt-5.5', inputTokens: 100_000, requests: 1 }), price);
		const long = costAtPrice(entry({ model: 'gpt-5.5', inputTokens: 300_000, requests: 1 }), price);
		expect(short).toBeCloseTo(0.5, 6);
		expect(long).toBeCloseTo(3, 6);
	});

	test('without a call count the base rate applies (the average is unknowable)', () => {
		const price = findModelPrice('openai', 'gpt-5.5')!;
		expect(costAtPrice(entry({ model: 'gpt-5.5', inputTokens: 300_000, requests: 0 }), price)).toBeCloseTo(1.5, 6);
	});
});

describe('settleCost', () => {
	test("a positive engine figure wins over the list", () => {
		expect(settleCost(entry({ inputTokens: 10, costUsd: 0.42 }), 'anthropic', 'subscription')).toEqual({ costUsd: 0.42, costSource: 'engine' });
	});

	test('no engine figure → estimated from the list', () => {
		const settled = settleCost(entry({ inputTokens: 1_000_000 }), 'anthropic', 'api');
		expect(settled.costSource).toBe('estimated');
		expect(settled.costUsd).toBeCloseTo(2, 6);
	});

	test("a subscription reseller's 0 is replaced by the maker's price (API-equivalent)", () => {
		const settled = settleCost(entry({ model: 'claude-haiku-4.5', inputTokens: 1_000_000 }), 'github-copilot', 'subscription');
		expect(settled.costUsd).toBeCloseTo(1, 6);
	});

	test('a free model stays free', () => {
		expect(settleCost(entry({ model: 'deepseek-v4-flash-free', inputTokens: 5000 }), 'opencode', 'api')).toEqual({ costUsd: 0, costSource: 'estimated' });
	});

	test('an unlisted model the engine called free is free', () => {
		expect(settleCost(entry({ model: 'local-model', inputTokens: 5000, costUsd: 0 }), 'ollama', 'api')).toEqual({ costUsd: 0, costSource: 'engine' });
	});

	test('an unlisted model with no figure is unknown, not zero', () => {
		expect(settleCost(entry({ model: 'mystery', inputTokens: 5000 }), 'nowhere', 'api')).toEqual({ costUsd: null, costSource: 'unknown' });
	});
});

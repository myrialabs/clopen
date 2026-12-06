/**
 * A turn's share of an engine's running totals.
 */

import { describe, expect, test } from 'bun:test';
import type { UsageEntry } from '$shared/types/usage';
import { subtractTotals } from './session-totals';

function totals(model: string, input: number, output: number, cost: number | null = null, cacheRead = 0): UsageEntry {
	return { model, inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: 0, reasoningTokens: 0, requests: 0, costUsd: cost };
}

describe('subtractTotals', () => {
	test('the turn is the growth since the session it resumed from', () => {
		// Recorded Claude numbers: cache reads 10,506 after turn 2, 24,459 after turn 3.
		const delta = subtractTotals([totals('haiku', 1178, 30, 0.00387, 24459)], [totals('haiku', 1176, 27, 0.00372, 10506)]);
		expect(delta).toHaveLength(1);
		expect(delta[0]!.inputTokens).toBe(2);
		expect(delta[0]!.outputTokens).toBe(3);
		expect(delta[0]!.cacheReadTokens).toBe(13953);
		expect(delta[0]!.costUsd).toBeCloseTo(0.00015, 8);
	});

	test('a model new to the session counts in full', () => {
		const delta = subtractTotals([totals('a', 10, 1), totals('b', 5, 5)], [totals('a', 10, 1)]);
		expect(delta.map(e => e.model)).toEqual(['b']);
		expect(delta[0]!.inputTokens).toBe(5);
	});

	test('a model with nothing new is left out', () => {
		expect(subtractTotals([totals('a', 10, 1, 0.1)], [totals('a', 10, 1, 0.1)])).toEqual([]);
	});

	test('counts that went down were reset — the current totals are all new', () => {
		const delta = subtractTotals([totals('a', 4, 2, 0.01)], [totals('a', 100, 50, 0.5)]);
		expect(delta[0]!.inputTokens).toBe(4);
		expect(delta[0]!.costUsd).toBe(0.01);
	});

	test('an engine without cost keeps cost unknown', () => {
		expect(subtractTotals([totals('gpt', 200, 20)], [totals('gpt', 100, 10)])[0]!.costUsd).toBeNull();
	});
});

/**
 * Counting a turn's model calls: one engine's "input" is another's "input
 * plus cache", and some engines repeat a call's usage on several messages.
 */

import { describe, expect, test } from 'bun:test';
import { TurnTally, callUsage } from './usage-billing';

describe('callUsage', () => {
	test('OpenAI-convention input has the cache taken out', () => {
		const entry = callUsage('gpt', { input: 13378, cacheRead: 10880, output: 5, inputIncludesCache: true });
		expect(entry.inputTokens).toBe(2498);
		expect(entry.cacheReadTokens).toBe(10880);
	});

	test('Anthropic-convention input is already uncached', () => {
		expect(callUsage('claude', { input: 2, cacheRead: 13941 }).inputTokens).toBe(2);
	});
});

describe('TurnTally', () => {
	test('a call repeated on several messages counts once, at its latest numbers', () => {
		const tally = new TurnTally();
		tally.add(callUsage('claude', { input: 2, output: 1 }), 'msg_1');
		tally.add(callUsage('claude', { input: 2, output: 40 }), 'msg_1');
		tally.add(callUsage('claude', { input: 3, output: 5 }), 'msg_2');
		expect(tally.entries()).toEqual([{ ...callUsage('claude', { input: 5, output: 45 }), requests: 2 }]);
	});

	test('calls without an id all count, grouped per model', () => {
		const tally = new TurnTally();
		tally.add(callUsage('a', { input: 1, costUsd: 0.1 }));
		tally.add(callUsage('a', { input: 1, costUsd: 0.2 }));
		tally.add(callUsage('b', { input: 7 }));
		const entries = tally.entries();
		expect(entries.find(e => e.model === 'a')).toMatchObject({ inputTokens: 2, requests: 2 });
		expect(entries.find(e => e.model === 'a')!.costUsd).toBeCloseTo(0.3, 10);
		expect(entries.find(e => e.model === 'b')!.costUsd).toBeNull();
	});

	test('reset empties it for the next turn', () => {
		const tally = new TurnTally();
		tally.add(callUsage('a', { input: 1 }), 'x');
		tally.reset();
		expect(tally.isEmpty).toBe(true);
		expect(tally.entries()).toEqual([]);
	});
});

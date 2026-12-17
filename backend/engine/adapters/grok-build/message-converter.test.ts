/**
 * Grok Build reports a context compaction in two pieces: a `summary` message on
 * the run stream (running → completed | error, no text) and the summary text
 * on an `onDelta` `summary` update. The SDK does not promise which comes first,
 * so both orders must end in the same boundary + summary pair Claude writes.
 */

import { describe, expect, test } from 'bun:test';
import type { SDKMessage } from '@cursor/sdk';
import type { EngineOutput, MessageEngine } from '$shared/types/unified';
import { createGrokBuildMessageConverter } from './message-converter';
import { handleStreamError } from './error-handler';

const engine: MessageEngine = {
	type: 'grok-build',
	provider: 'grok-build',
	model: { id: 'composer-2.5', name: 'Composer 2.5' },
	account: { id: 1, name: 'a' }
};

function summary(status: 'running' | 'completed' | 'error', fallback?: boolean): SDKMessage {
	return { type: 'summary', agent_id: 'ag', run_id: 'r', status, ...(fallback ? { fallback } : {}) };
}

const types = (out: EngineOutput[]) => out.map(o => o.type);

describe('Grok Build context compaction', () => {
	test('text first, then completion → boundary followed by the summary', () => {
		const c = createGrokBuildMessageConverter({ engine, sessionId: 's' });
		expect(c.convert(summary('running'))).toEqual([]);
		expect(c.noteSummaryText('  The user is renaming an engine.  ')).toEqual([]);
		const out = c.convert(summary('completed'));
		expect(types(out)).toEqual(['compact_boundary', 'user']);
		expect(out[0]).toMatchObject({ type: 'compact_boundary', trigger: 'auto', preTokens: 0, engine });
		expect(out[1]).toMatchObject({ synthetic: true, content: [{ type: 'text', text: 'The user is renaming an engine.' }] });
	});

	test('completion first, then text → the boundary waits for its summary', () => {
		const c = createGrokBuildMessageConverter({ engine, sessionId: 's' });
		expect(types(c.convert(summary('completed')))).toEqual(['compact_boundary']);
		const late = c.noteSummaryText('Summary');
		expect(types(late)).toEqual(['user']);
		// Only the one boundary takes it.
		expect(c.noteSummaryText('Another')).toEqual([]);
	});

	test('a failed compaction writes nothing and drops its text', () => {
		const c = createGrokBuildMessageConverter({ engine, sessionId: 's' });
		c.noteSummaryText('Half-written');
		expect(c.convert(summary('error'))).toEqual([]);
		expect(types(c.convert(summary('completed')))).toEqual(['compact_boundary']);
	});

	test('a fallback compaction has no summary to show', () => {
		const c = createGrokBuildMessageConverter({ engine, sessionId: 's' });
		c.noteSummaryText('Ignored');
		expect(types(c.convert(summary('completed', true)))).toEqual(['compact_boundary']);
		expect(c.noteSummaryText('Still ignored')).toEqual([]);
	});

	test('buffered text is flushed before the boundary', () => {
		const c = createGrokBuildMessageConverter({ engine, sessionId: 's' });
		c.convert({ type: 'assistant', agent_id: 'ag', run_id: 'r', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it' }] } } as SDKMessage);
		const out = c.convert(summary('completed'));
		expect(types(out).indexOf('assistant')).toBeLessThan(types(out).indexOf('compact_boundary'));
	});
});

describe('Grok Build errors', () => {
	function messageOf(error: Error): string {
		try {
			handleStreamError(error);
		} catch (thrown) {
			return (thrown as Error).message;
		}
		return '';
	}

	test('a rate limit names when to try again', () => {
		const error = Object.assign(new Error('Too many requests'), { name: 'RateLimitError', retryAfterMs: 65_000 });
		expect(messageOf(error)).toBe('Grok Build rate limit or usage cap exceeded. Try again in 1m 05s.');
	});

	test('a rate limit without a hint keeps the generic advice', () => {
		const error = Object.assign(new Error('Too many requests'), { name: 'RateLimitError' });
		expect(messageOf(error)).toBe('Grok Build rate limit or usage cap exceeded. Try again later or switch account.');
	});

	test('an unavailable feature says so', () => {
		const error = Object.assign(new Error('Steering is not enabled for this team'), { name: 'FeatureUnavailableError' });
		expect(messageOf(error)).toBe('Grok Build: this feature is not available on your account. Steering is not enabled for this team');
	});

	test('a cancelled run is not an error', () => {
		expect(messageOf(new Error('Run cancelled'))).toBe('');
	});
});

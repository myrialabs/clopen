/**
 * A provider limit stands every memory call down, globally, and doubles on a
 * repeat; the in-flight calls of the same burst do not count again.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { isProviderLimitError, memoryModelPauseRemaining, noteMemoryModelFailure, noteMemoryModelSuccess } from './model-pause';

afterEach(() => noteMemoryModelSuccess());

describe('memory model pause', () => {
	it('recognises limits, not every failure', () => {
		expect(isProviderLimitError('Free usage limit reached')).toBe(true);
		expect(isProviderLimitError('Rate limited: the provider asked to wait 1h 0m before retrying')).toBe(true);
		expect(isProviderLimitError('exceeded retry limit, last status: 429 Too Many Requests')).toBe(true);
		expect(isProviderLimitError('Extraction timed out after 240s')).toBe(false);
		expect(isProviderLimitError('OpenCode returned empty response')).toBe(false);
	});

	it('pauses on a limit and ignores other failures', () => {
		expect(noteMemoryModelFailure('Extraction timed out after 240s')).toBe(false);
		expect(memoryModelPauseRemaining()).toBe(0);
		expect(noteMemoryModelFailure('Free usage limit reached')).toBe(true);
		const first = memoryModelPauseRemaining();
		expect(first).toBeGreaterThan(9 * 60_000);
		expect(first).toBeLessThanOrEqual(10 * 60_000);
	});

	it('a burst of in-flight failures is one strike', () => {
		noteMemoryModelFailure('Rate limit exceeded');
		const first = memoryModelPauseRemaining();
		noteMemoryModelFailure('Rate limit exceeded');
		noteMemoryModelFailure('Rate limit exceeded');
		expect(memoryModelPauseRemaining()).toBeLessThanOrEqual(first);
	});

	it('a success clears it', () => {
		noteMemoryModelFailure('Rate limit exceeded');
		noteMemoryModelSuccess();
		expect(memoryModelPauseRemaining()).toBe(0);
	});
});

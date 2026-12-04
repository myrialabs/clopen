/**
 * A stream shows "waiting for background work" only between turns: after an
 * engine turn's result, while background work it started is still running.
 */

import { describe, it, expect } from 'bun:test';
import { isEngineSilent, waitingOnBackground } from './stream-manager';
import { ENGINE_SILENCE_MS } from '$shared/utils/engine-status';

const task = (id: string) => ({ id });

describe('waitingOnBackground', () => {
	it('counts the tasks of an active stream between turns', () => {
		expect(waitingOnBackground({ status: 'active', betweenTurns: true, backgroundTasks: [task('a'), task('b')] })).toBe(2);
	});

	it('is 0 while the engine is producing output, even with work running', () => {
		expect(waitingOnBackground({ status: 'active', betweenTurns: false, backgroundTasks: [task('a')] })).toBe(0);
	});

	it('is 0 between turns once nothing runs in the background', () => {
		expect(waitingOnBackground({ status: 'active', betweenTurns: true, backgroundTasks: [] })).toBe(0);
		expect(waitingOnBackground({ status: 'active', betweenTurns: true })).toBe(0);
	});

	it('is 0 for a stream that is no longer active', () => {
		expect(waitingOnBackground({ status: 'completed', betweenTurns: true, backgroundTasks: [task('a')] })).toBe(0);
	});
});

/**
 * A running turn is reported as silent after ENGINE_SILENCE_MS with nothing
 * from the engine — but not while that quiet is expected.
 */
describe('isEngineSilent', () => {
	const now = 10_000_000;
	const quiet = (over: Partial<Parameters<typeof isEngineSilent>[0]> = {}) => ({
		status: 'active' as const,
		betweenTurns: false,
		openToolUses: new Set<string>(),
		engineStatus: null,
		lastOutputAt: now - ENGINE_SILENCE_MS,
		...over
	});

	it('flags an active turn quiet for the threshold', () => {
		expect(isEngineSilent(quiet(), now)).toBe(true);
		expect(isEngineSilent(quiet({ lastOutputAt: now - ENGINE_SILENCE_MS + 1 }), now)).toBe(false);
	});

	it('not while a tool is running or the user is being asked', () => {
		expect(isEngineSilent(quiet({ openToolUses: new Set(['tool-1']) }), now)).toBe(false);
	});

	it('not between turns, waiting on background work', () => {
		expect(isEngineSilent(quiet({ betweenTurns: true }), now)).toBe(false);
	});

	it('not for a finished stream, nor twice', () => {
		expect(isEngineSilent(quiet({ status: 'completed' }), now)).toBe(false);
		expect(isEngineSilent(quiet({ engineStatus: { kind: 'silent', since: now - ENGINE_SILENCE_MS } }), now)).toBe(false);
	});

	it('an announced retry counts the silence from when it is due', () => {
		const retrying = (retryAt: number) => quiet({
			lastOutputAt: now - 5 * ENGINE_SILENCE_MS,
			engineStatus: { kind: 'retrying', attempt: 1, maxAttempts: 5, retryAt, reason: 'Rate limited' }
		});
		expect(isEngineSilent(retrying(now + 10_000), now)).toBe(false);
		expect(isEngineSilent(retrying(now - ENGINE_SILENCE_MS + 1), now)).toBe(false);
		expect(isEngineSilent(retrying(now - ENGINE_SILENCE_MS), now)).toBe(true);
	});
});

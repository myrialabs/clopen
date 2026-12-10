/**
 * The background work a stream tracks: what the engine still runs, then how
 * the last few tasks ended.
 */

import { describe, it, expect } from 'bun:test';
import { isEngineSilent, mergeBackgroundTasks, runningBackgroundTasks } from './stream-manager';
import { ENGINE_SILENCE_MS } from '$shared/utils/engine-status';
import type { BackgroundTask, TrackedBackgroundTask } from '$shared/types/unified';

const task = (id: string): BackgroundTask => ({ id, kind: 'shell', title: id, startedAt: '2026-01-01T00:00:00.000Z' });
const running = (id: string): TrackedBackgroundTask => ({ ...task(id), status: 'running' });

describe('runningBackgroundTasks', () => {
	it('lists what an active stream still runs', () => {
		const tasks = [running('a'), { ...running('b'), status: 'completed' as const }];
		expect(runningBackgroundTasks({ status: 'active', backgroundTasks: tasks }).map((t) => t.id)).toEqual(['a']);
	});

	it('is empty once the stream is over, or without work', () => {
		expect(runningBackgroundTasks({ status: 'completed', backgroundTasks: [running('a')] })).toEqual([]);
		expect(runningBackgroundTasks({ status: 'active' })).toEqual([]);
	});
});

describe('mergeBackgroundTasks', () => {
	const now = '2026-01-01T00:01:00.000Z';

	it('marks a task missing from the complete list as ended, as the engine says', () => {
		const merged = mergeBackgroundTasks([running('a'), running('b')], { tasks: [task('b')], ended: [{ id: 'a', status: 'stopped' }] }, now);
		expect(merged).toEqual([running('b'), { ...running('a'), status: 'stopped', endedAt: now }]);
	});

	it('counts a task that left without word as completed', () => {
		expect(mergeBackgroundTasks([running('a')], { tasks: [] }, now)).toEqual([{ ...running('a'), status: 'completed', endedAt: now }]);
	});

	it('keeps the ended ones it had, and a task that shows up again runs again', () => {
		const ended = { ...running('a'), status: 'failed' as const, endedAt: now };
		expect(mergeBackgroundTasks([ended], { tasks: [task('c')] }, now)).toEqual([running('c'), ended]);
		expect(mergeBackgroundTasks([ended], { tasks: [task('a')] }, now)).toEqual([running('a')]);
	});

	it('keeps only the newest ended tasks', () => {
		const many = Array.from({ length: 15 }, (_, i) => ({ ...running(`t${i}`), status: 'completed' as const }));
		const merged = mergeBackgroundTasks(many, { tasks: [] }, now);
		expect(merged).toHaveLength(10);
		expect(merged[0].id).toBe('t5');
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

	it('not while background work runs, even without a turn gap (Copilot, Qwen)', () => {
		expect(isEngineSilent(quiet({ backgroundTasks: [running('a')] }), now)).toBe(false);
		expect(isEngineSilent(quiet({ backgroundTasks: [{ ...running('a'), status: 'completed' }] }), now)).toBe(true);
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

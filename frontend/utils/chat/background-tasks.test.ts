import { describe, expect, test } from 'bun:test';
import { groupBackgroundTasks, nextClockOffset, visibleBackgroundTasks } from './background-tasks';
import type { TrackedBackgroundTask } from '$shared/types/unified';

const start = Date.parse('2026-01-01T00:00:00.000Z');
const task = (id: string, over: Partial<TrackedBackgroundTask> = {}): TrackedBackgroundTask => ({
	id,
	kind: 'shell',
	title: id,
	startedAt: new Date(start).toISOString(),
	status: 'running',
	...over
});
const shown = (tasks: TrackedBackgroundTask[], afterMs: number) =>
	visibleBackgroundTasks(tasks, start + afterMs).map((t) => t.id);

describe('visibleBackgroundTasks', () => {
	test('a command the turn waits on shows after ten seconds', () => {
		const tasks = [task('a', { origin: 'foreground' })];
		expect(shown(tasks, 9_999)).toEqual([]);
		expect(shown(tasks, 10_000)).toEqual(['a']);
	});

	test('background work shows after three seconds', () => {
		const tasks = [task('engine'), task('kept', { origin: 'kept' })];
		expect(shown(tasks, 2_999)).toEqual([]);
		expect(shown(tasks, 3_000)).toEqual(['engine', 'kept']);
	});

	test('what ended shows only when it ran long enough', () => {
		const ended = (id: string, ranMs: number) =>
			task(id, { status: 'completed', endedAt: new Date(start + ranMs).toISOString() });
		expect(shown([ended('quick', 100), ended('long', 5_000)], 60_000)).toEqual(['long']);
	});

	test('a detached process that failed shows however short it ran', () => {
		const endedAt = new Date(start + 100).toISOString();
		expect(shown([task('a', { origin: 'kept', status: 'failed', endedAt })], 60_000)).toEqual(['a']);
	});

	test('a call moved to the background is listed once', () => {
		const tasks = [task('tool:1', { origin: 'foreground', toolUseId: '1' }), task('bg', { toolUseId: '1' })];
		expect(shown(tasks, 20_000)).toEqual(['bg']);
	});
});

describe('groupBackgroundTasks', () => {
	test('splits by where the work runs and leaves out empty groups', () => {
		const groups = groupBackgroundTasks([
			task('other', { origin: 'kept', fromOtherChat: true }),
			task('kept', { origin: 'kept' }),
			task('turn', { origin: 'foreground' })
		]);
		expect(groups.map((g) => [g.id, g.tasks.map((t) => t.id)])).toEqual([
			['turn', ['turn']],
			['background', ['kept']],
			['other-chats', ['other']]
		]);
		expect(groupBackgroundTasks([task('a')]).map((g) => g.id)).toEqual(['background']);
	});
});

describe('nextClockOffset', () => {
	test('keeps the smallest sample, the one that travelled fastest', () => {
		expect(nextClockOffset(null, 500)).toBe(500);
		expect(nextClockOffset(500, 120)).toBe(120);
		expect(nextClockOffset(120, 900)).toBe(120);
		expect(nextClockOffset(120, -4_000)).toBe(-4_000);
	});

	test('follows a clock that was changed', () => {
		expect(nextClockOffset(120, 3_600_000)).toBe(3_600_000);
	});
});

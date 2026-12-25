import { describe, expect, test } from 'bun:test';
import { BackgroundTaskTracker, backgroundTaskKind } from './background-tasks';

const shell = (id: string) => ({ id, kind: 'shell' as const, title: id });

describe('backgroundTaskKind', () => {
	test('sorts engine task types into kinds', () => {
		expect(backgroundTaskKind('local_bash')).toBe('shell');
		expect(backgroundTaskKind('monitor')).toBe('shell');
		expect(backgroundTaskKind('local_agent')).toBe('agent');
		expect(backgroundTaskKind('local_workflow')).toBe('workflow');
		expect(backgroundTaskKind('remote_thing')).toBe('other');
		expect(backgroundTaskKind(undefined)).toBe('other');
	});
});

describe('BackgroundTaskTracker', () => {
	test('keeps the first start time of a task across lists', () => {
		const tracker = new BackgroundTaskTracker();
		const first = tracker.replace('s', [{ ...shell('a'), startedAt: '2026-01-01T00:00:00.000Z' }]);
		const again = tracker.replace('s', [{ ...shell('a'), startedAt: '2026-01-01T00:05:00.000Z' }]);
		expect(first.tasks[0].startedAt).toBe('2026-01-01T00:00:00.000Z');
		expect(again.tasks[0].startedAt).toBe('2026-01-01T00:00:00.000Z');
	});

	test('reports tasks that left the list with the status noted for them', () => {
		const tracker = new BackgroundTaskTracker();
		tracker.replace('s', [shell('a'), shell('b')]);
		tracker.noteEnded('a', 'failed');
		const event = tracker.replace('s', []);
		expect(event.ended).toEqual([{ id: 'a', status: 'failed' }, { id: 'b', status: 'completed' }]);
		expect(tracker.replace('s', []).ended).toBeUndefined();
	});

	test('names the tool call and its command once linked, asking to send the list again', () => {
		const tracker = new BackgroundTaskTracker();
		tracker.noteCall('tool-1', 'npm run dev');
		tracker.replace('s', [shell('a')]);
		expect(tracker.linkToolUse('a', 'tool-1')).toBe(true);
		expect(tracker.linkToolUse('a', 'tool-1')).toBe(false);
		expect(tracker.snapshot('s').tasks[0]).toMatchObject({ toolUseId: 'tool-1', command: 'npm run dev' });
	});

	test('work moved to the background while running started with its call', () => {
		const tracker = new BackgroundTaskTracker();
		tracker.noteCall('tool-1', 'bun test', '2026-01-01T00:00:00.000Z');
		tracker.linkToolUse('a', 'tool-1');
		expect(tracker.replace('s', [shell('a')]).tasks[0].startedAt).toBe('2026-01-01T00:00:00.000Z');
	});

	test('a link for a task not listed yet is kept for when it joins', () => {
		const tracker = new BackgroundTaskTracker();
		expect(tracker.linkToolUse('a', 'tool-1')).toBe(false);
		expect(tracker.replace('s', [shell('a')]).tasks[0].toolUseId).toBe('tool-1');
	});

	test('add and remove for engines that only report starts and ends', () => {
		const tracker = new BackgroundTaskTracker();
		tracker.add('s', shell('a'));
		expect(tracker.add('s', shell('b')).tasks.map((t) => t.id)).toEqual(['a', 'b']);
		expect(tracker.remove('s', 'a', 'stopped')?.ended).toEqual([{ id: 'a', status: 'stopped' }]);
		expect(tracker.remove('s', 'a', 'stopped')).toBeNull();
	});
});

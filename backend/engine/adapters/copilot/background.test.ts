import { describe, expect, test } from 'bun:test';
import { BackgroundTaskTracker } from '../background-tasks';
import { appendShellOutput, copilotBackgroundWork, SHELL_OUTPUT_CALLS, SHELL_OUTPUT_LIMIT, type ShellOutputBuffer } from './background';

describe('copilotBackgroundWork', () => {
	test('lists running shells and agents, matching a shell to its call by command', () => {
		const event = copilotBackgroundWork(new BackgroundTaskTracker(), 's1', [
			{ type: 'shell', id: 'sh1', status: 'running', description: 'Dev server', command: 'npm run dev', startedAt: '2026-01-01T00:00:00.000Z' },
			{ type: 'agent', id: 'ag1', status: 'idle', description: 'Review', toolCallId: 'call-2', displayName: 'Reviewer' },
			{ type: 'client', id: 'c1', status: 'running' },
		], new Map([['npm run dev', 'call-1']]));

		expect(event.tasks).toEqual([
			{ id: 'sh1', kind: 'shell', title: 'Dev server', command: 'npm run dev', toolUseId: 'call-1', startedAt: '2026-01-01T00:00:00.000Z', canReadOutput: true, canStop: true },
			{ id: 'ag1', kind: 'agent', title: 'Reviewer', toolUseId: 'call-2', startedAt: expect.any(String), canStop: true },
		]);
	});

	test('a task the list shows as ended leaves with its status', () => {
		const tracker = new BackgroundTaskTracker();
		copilotBackgroundWork(tracker, 's1', [{ type: 'shell', id: 'sh1', status: 'running', command: 'sleep 9' }]);
		const event = copilotBackgroundWork(tracker, 's1', [{ type: 'shell', id: 'sh1', status: 'cancelled', command: 'sleep 9' }]);
		expect(event.tasks).toEqual([]);
		expect(event.ended).toEqual([{ id: 'sh1', status: 'stopped' }]);
	});
});

describe('appendShellOutput', () => {
	test('appends chunks per tool call in arrival order', () => {
		const buffers = new Map<string, ShellOutputBuffer>();
		appendShellOutput(buffers, 'call-1', 'ready ');
		appendShellOutput(buffers, 'call-2', 'other');
		appendShellOutput(buffers, 'call-1', 'on :5173\n');
		expect(buffers.get('call-1')).toEqual({ text: 'ready on :5173\n', truncated: false });
		expect(buffers.get('call-2')).toEqual({ text: 'other', truncated: false });
	});

	test('keeps only the end of a long output and says so', () => {
		const buffers = new Map<string, ShellOutputBuffer>();
		appendShellOutput(buffers, 'call-1', 'a'.repeat(SHELL_OUTPUT_LIMIT));
		appendShellOutput(buffers, 'call-1', 'END');
		const buffer = buffers.get('call-1')!;
		expect(buffer.text.length).toBe(SHELL_OUTPUT_LIMIT);
		expect(buffer.text.endsWith('END')).toBe(true);
		expect(buffer.truncated).toBe(true);
	});

	test('drops the oldest call once a run holds too many', () => {
		const buffers = new Map<string, ShellOutputBuffer>();
		for (let i = 0; i <= SHELL_OUTPUT_CALLS; i++) appendShellOutput(buffers, `call-${i}`, 'x');
		expect(buffers.size).toBe(SHELL_OUTPUT_CALLS);
		expect(buffers.has('call-0')).toBe(false);
		expect(buffers.has(`call-${SHELL_OUTPUT_CALLS}`)).toBe(true);
	});
});

import { describe, expect, test } from 'bun:test';
import { BackgroundTaskTracker } from '../background-tasks';
import { copilotBackgroundWork } from './background';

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

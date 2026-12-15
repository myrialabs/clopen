import { describe, expect, test } from 'bun:test';
import { createSdkMessageConverter, mapAssistantContent } from './message-converter';

describe('Claude workflow tools', () => {
	test('keeps Workflow and REPL canonical', () => {
		const blocks = mapAssistantContent([
			{ type: 'tool_use', id: 'workflow-1', name: 'Workflow', input: { name: 'audit' } },
			{ type: 'tool_use', id: 'repl-1', name: 'REPL', input: { code: 'return 1' } },
		] as any);

		expect(blocks.map(block => block.type === 'tool_use' ? block.name : block.type)).toEqual(['Workflow', 'REPL']);
	});

	test('threads workflow task lifecycle into the Workflow parent', () => {
		const convert = createSdkMessageConverter();
		const started = [...convert({
			type: 'system', subtype: 'task_started', session_id: 'session-1', uuid: 'started-1',
			task_id: 'task-1', tool_use_id: 'workflow-1', task_type: 'local_workflow',
			workflow_name: 'audit', description: 'Audit repository',
		} as any)];
		const progress = [...convert({
			type: 'system', subtype: 'task_progress', session_id: 'session-1', uuid: 'progress-1',
			task_id: 'task-1', description: 'Audit repository', last_tool_name: 'Read',
			usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 },
		} as any)];
		const staticHeartbeat = [...convert({
			type: 'system', subtype: 'task_progress', session_id: 'session-1', uuid: 'progress-3',
			task_id: 'task-1', description: 'Audit repository',
			usage: { total_tokens: 3, tool_uses: 2, duration_ms: 3 },
		} as any)];

		expect(started[0]).toMatchObject({ type: 'assistant', parent: { toolUseId: 'workflow-1' } });
		expect(progress).toEqual([]);
		expect(staticHeartbeat).toEqual([]);
	});
});

describe('Claude sub-agent scoping', () => {
	const thinkingMessage = (parentToolUseId: string | null) => ({
		type: 'assistant', session_id: 'session-1', uuid: crypto.randomUUID(), parent_tool_use_id: parentToolUseId,
		message: {
			model: 'claude-test', stop_reason: null, usage: null,
			content: [
				{ type: 'thinking', thinking: 'considering the files' },
				{ type: 'text', text: 'done', citations: null },
			],
		},
	} as any);

	test('keeps a sub-agent\'s thinking inside its Agent tool', () => {
		const outputs = [...createSdkMessageConverter()(thinkingMessage('agent-1'))];
		const reasoning = outputs.find(o => o.type === 'reasoning');
		const assistant = outputs.find(o => o.type === 'assistant');
		expect(reasoning).toMatchObject({ parent: { toolUseId: 'agent-1' }, text: 'considering the files' });
		expect(assistant).toMatchObject({ parent: { toolUseId: 'agent-1' } });
	});

	test('leaves root thinking at the root', () => {
		const outputs = [...createSdkMessageConverter()(thinkingMessage(null))];
		expect(outputs.find(o => o.type === 'reasoning')).toMatchObject({ parent: { toolUseId: null } });
	});

	test('drops a sub-agent\'s live partials without disturbing the root block state', () => {
		const convert = createSdkMessageConverter();
		const partial = (parent: string | null, event: Record<string, unknown>) => ({
			type: 'stream_event', session_id: 'session-1', uuid: crypto.randomUUID(), parent_tool_use_id: parent, event,
		} as any);

		// Root opens a thinking block at index 0.
		[...convert(partial(null, { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }))];
		// A sub-agent opens and closes a text block at the same index.
		const child = [
			...convert(partial('agent-1', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })),
			...convert(partial('agent-1', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'child' } })),
			...convert(partial('agent-1', { type: 'content_block_stop', index: 0 })),
		];
		expect(child).toEqual([]);

		// The root's block still closes as reasoning.
		const stop = [...convert(partial(null, { type: 'content_block_stop', index: 0 }))];
		expect(stop).toEqual([{ type: 'stream_event', event: 'stop', sessionId: 'session-1', reasoning: true }]);
	});
});

describe('Claude background work', () => {
	const changed = (uuid: string, tasks: unknown[]) => ({ type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', uuid, tasks }) as any;
	const bash = { task_id: 'b1', run_id: 'r1', task_type: 'local_bash', description: 'Start dev server' };

	test('reports the complete background task list, empty once everything finished', () => {
		const convert = createSdkMessageConverter();
		const [running] = [...convert(changed('bg-1', [bash]))] as any[];
		const [done] = [...convert(changed('bg-2', []))] as any[];

		expect(running.tasks).toEqual([{ id: 'b1', kind: 'shell', title: 'Start dev server', startedAt: expect.any(String), canReadOutput: true, canStop: true }]);
		expect(done).toEqual({ type: 'background_work', sessionId: 'session-1', tasks: [], ended: [{ id: 'b1', status: 'completed' }] });
	});

	test('leaves out ambient tasks, which are not activity', () => {
		const convert = createSdkMessageConverter();
		const [event] = [...convert(changed('bg-1', [{ ...bash, task_id: 'w1', ambient: true }, bash]))] as any[];
		expect(event.tasks.map((t: { id: string }) => t.id)).toEqual(['b1']);
	});

	test('links the tool call and its command, even when the task joined the list first', () => {
		const convert = createSdkMessageConverter();
		[...convert({
			type: 'assistant', session_id: 'session-1', uuid: 'a-1', parent_tool_use_id: null,
			message: { id: 'm1', role: 'assistant', model: 'x', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'npm run dev' } }] },
		} as any)];
		[...convert(changed('bg-1', [bash]))];
		const [linked] = [...convert({ type: 'system', subtype: 'task_started', session_id: 'session-1', uuid: 's-1', task_id: 'b1', tool_use_id: 'tool-1', task_type: 'local_bash', description: 'Start dev server' } as any)] as any[];
		expect(linked.tasks[0]).toMatchObject({ id: 'b1', toolUseId: 'tool-1', command: 'npm run dev' });
	});

	test('reports how a task ended', () => {
		const convert = createSdkMessageConverter();
		[...convert(changed('bg-1', [bash]))];
		[...convert({ type: 'system', subtype: 'task_notification', session_id: 'session-1', uuid: 'n-1', task_id: 'b1', status: 'stopped', output_file: '', summary: '' } as any)];
		const [done] = [...convert(changed('bg-2', []))] as any[];
		expect(done.ended).toEqual([{ id: 'b1', status: 'stopped' }]);
	});
});

describe('Claude lost session writes', () => {
	const lost = (fields: Record<string, unknown>) => ({ type: 'system', subtype: 'session_writes_lost', session_id: 'session-1', uuid: 'lost-1', ...fields }) as any;

	test('warns that a full disk kept part of the chat from being saved', () => {
		const [event] = [...createSdkMessageConverter()(lost({ error_code: 'ENOSPC', lost: ['transcript'], transcript_session_ids: ['session-1'] }))] as any[];
		expect(event).toMatchObject({ type: 'notification', sessionId: 'session-1', level: 'warning' });
		expect(event.message).toContain('the disk is full');
		expect(event.message).toContain('may miss earlier messages');
	});

	test('names the quota and only the settings when the transcript was kept', () => {
		const [event] = [...createSdkMessageConverter()(lost({ error_code: 'EDQUOT', lost: ['global_config'] }))] as any[];
		expect(event.message).toContain('the disk quota is used up');
		expect(event.message).not.toContain('conversation');
	});
});

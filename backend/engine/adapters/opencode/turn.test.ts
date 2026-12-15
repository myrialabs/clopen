import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { closeDatabase, initializeDatabase } from '$backend/database';
import type { EngineOutput } from '$shared/types/unified';
import type { HostEvent } from './host';
import { OpenCodeTurn } from './turn';
import { attachmentTransport } from './models';

const ROOT = 'ses_root';
const CHILD = 'ses_child';
const MODEL = { providerId: 'acme', modelId: 'acme-1' };
const TOKENS = { input: 100, output: 20, reasoning: 5, cache: { read: 0, write: 0 } };

// Tool names resolve against the MCP registry, which reads which servers are enabled.
beforeAll(async () => {
	await initializeDatabase();
});

afterAll(() => {
	closeDatabase();
});

/** An Open Code event as the host emits it; only `type` and `data` matter here. */
function ev(type: string, data: Record<string, unknown>): HostEvent {
	return { id: `evt_${type}`, created: 0, type, data } as unknown as HostEvent;
}

function run(turn: OpenCodeTurn, events: HostEvent[]): EngineOutput[] {
	const out: EngineOutput[] = [...turn.begin()];
	for (const event of events) out.push(...turn.handle(event));
	return out;
}

/** Outputs reduced to what the chat renders, for readable assertions. */
function shape(outputs: EngineOutput[]): string[] {
	return outputs.map(output => {
		if (output.type === 'stream_event') return `${output.reasoning ? 'reasoning-' : ''}${output.event}${output.event === 'delta' ? `:${output.text}` : ''}`;
		if (output.type === 'assistant') {
			const block = output.content[0];
			if (block.type === 'text') return `text:${block.text}`;
			return block.type === 'tool_use' ? `tool:${block.name}` : 'assistant';
		}
		if (output.type === 'user') {
			const block = output.content[0];
			return block.type === 'tool_result' ? `result:${block.toolUseId}` : 'user';
		}
		return output.type;
	});
}

describe('OpenCodeTurn', () => {
	test('streams text, shows it before the tool that follows, and ends on success', () => {
		const turn = new OpenCodeTurn(ROOT, MODEL);
		const out = run(turn, [
			ev('session.execution.started', { sessionID: ROOT }),
			ev('session.step.started', { sessionID: ROOT, assistantMessageID: 'msg_1', model: { id: 'acme-1', providerID: 'acme' } }),
			ev('session.text.started', { sessionID: ROOT, assistantMessageID: 'msg_1', ordinal: 0 }),
			ev('session.text.delta', { sessionID: ROOT, assistantMessageID: 'msg_1', ordinal: 0, delta: 'Let me look.' }),
			ev('session.tool.input.started', { sessionID: ROOT, assistantMessageID: 'msg_1', id: 'call_1', name: 'shell' }),
			ev('session.tool.called', { sessionID: ROOT, assistantMessageID: 'msg_1', id: 'call_1', input: { command: 'ls' }, executed: false }),
			// `ended` arrives after the tool call that followed the text — it must not show twice.
			ev('session.text.ended', { sessionID: ROOT, assistantMessageID: 'msg_1', ordinal: 0, text: 'Let me look.' }),
			ev('session.tool.success', { sessionID: ROOT, assistantMessageID: 'msg_1', id: 'call_1', content: [{ type: 'text', text: 'a.txt\n' }], executed: false }),
			ev('session.step.ended', { sessionID: ROOT, assistantMessageID: 'msg_1', finish: 'tool-calls', tokens: TOKENS, cost: 0.01 }),
			ev('session.step.started', { sessionID: ROOT, assistantMessageID: 'msg_2', model: { id: 'acme-1', providerID: 'acme' } }),
			ev('session.text.delta', { sessionID: ROOT, assistantMessageID: 'msg_2', ordinal: 0, delta: 'One file.' }),
			ev('session.text.ended', { sessionID: ROOT, assistantMessageID: 'msg_2', ordinal: 0, text: 'One file.' }),
			ev('session.step.ended', { sessionID: ROOT, assistantMessageID: 'msg_2', finish: 'stop', tokens: TOKENS, cost: 0.02 }),
			ev('session.execution.succeeded', { sessionID: ROOT })
		]);

		expect(turn.outcome).toEqual({ kind: 'succeeded' });
		const result = [...turn.finish()];
		expect(shape([...out, ...result])).toEqual([
			'start',
			'delta:Let me look.',
			'stop', 'text:Let me look.', 'tool:Bash', 'start',
			'stop', 'result:call_1', 'start',
			'stop', 'start',
			'delta:One file.',
			'stop', 'text:One file.', 'start',
			'stop', 'result'
		]);

		const toolUse = out.find(o => o.type === 'assistant' && o.content[0].type === 'tool_use');
		expect(toolUse && toolUse.type === 'assistant' && toolUse.content[0]).toMatchObject({ id: 'call_1', input: { command: 'ls' } });

		const final = result.at(-1);
		expect(final).toMatchObject({ type: 'result', subtype: 'success', stopReason: 'stop' });
		// Both model calls are billed, reasoning counted as output.
		expect(final && final.type === 'result' && final.billing?.entries.length).toBeGreaterThan(0);
	});

	test('shows reasoning as its own block before the text that follows it', () => {
		const turn = new OpenCodeTurn(ROOT, MODEL);
		const out = run(turn, [
			ev('session.reasoning.started', { sessionID: ROOT, assistantMessageID: 'msg_1', ordinal: 0 }),
			ev('session.reasoning.delta', { sessionID: ROOT, assistantMessageID: 'msg_1', ordinal: 0, delta: 'Thinking.' }),
			ev('session.text.delta', { sessionID: ROOT, assistantMessageID: 'msg_1', ordinal: 0, delta: 'Answer.' }),
			ev('session.reasoning.ended', { sessionID: ROOT, assistantMessageID: 'msg_1', ordinal: 0, text: 'Thinking.' })
		]);

		expect(shape(out)).toEqual([
			'start',
			'reasoning-start', 'reasoning-delta:Thinking.',
			'reasoning-stop', 'reasoning',
			'delta:Answer.'
		]);
	});

	test('holds a subagent result until the child finishes and nests its activity', () => {
		const turn = new OpenCodeTurn(ROOT, MODEL);
		const out = run(turn, [
			ev('session.execution.started', { sessionID: ROOT }),
			ev('session.tool.input.started', { sessionID: ROOT, assistantMessageID: 'msg_1', id: 'call_agent', name: 'subagent' }),
			ev('session.tool.called', { sessionID: ROOT, assistantMessageID: 'msg_1', id: 'call_agent', input: { agent: 'general', description: 'Look', prompt: 'Find it' }, executed: false }),
			ev('session.tool.progress', { sessionID: ROOT, assistantMessageID: 'msg_1', id: 'call_agent', metadata: { sessionID: CHILD, status: 'running' } }),
			// Open Code answers the call at once; the Agent block must not end here.
			ev('session.tool.success', { sessionID: ROOT, assistantMessageID: 'msg_1', id: 'call_agent', content: [{ type: 'text', text: 'working in the background' }], executed: false }),
			ev('session.execution.succeeded', { sessionID: ROOT })
		]);

		expect(turn.outcome).toBeNull();
		expect(shape(out)).not.toContain('result:call_agent');

		// Providers number calls per response, so the child's first call can share the parent's id.
		const child = [
			ev('session.tool.input.started', { sessionID: CHILD, assistantMessageID: 'msg_c', id: 'call_agent', name: 'read' }),
			ev('session.tool.called', { sessionID: CHILD, assistantMessageID: 'msg_c', id: 'call_agent', input: { path: 'a.txt' }, executed: false }),
			ev('session.tool.success', { sessionID: CHILD, assistantMessageID: 'msg_c', id: 'call_agent', content: [{ type: 'text', text: 'hello' }], executed: false }),
			ev('session.text.ended', { sessionID: CHILD, assistantMessageID: 'msg_c2', ordinal: 0, text: 'Found it in a.txt.' }),
			ev('experimental.job.updated', { info: { kind: 'subagent', id: CHILD, sessionID: ROOT, status: 'completed', childSessionID: CHILD, agent: 'General', description: 'Look', time: { started: 0 } } })
		].flatMap(event => [...turn.handle(event)]);

		const nested = child.find(o => o.type === 'assistant');
		expect(nested?.parent.toolUseId).toBe('call_agent');
		expect(nested && nested.type === 'assistant' && nested.content[0]).toMatchObject({ type: 'tool_use', name: 'Read', id: `${CHILD}:call_agent` });
		const nestedResult = child.find(o => o.type === 'user' && o.content[0].type === 'tool_result' && o.content[0].toolUseId === `${CHILD}:call_agent`);
		expect(nestedResult && nestedResult.type === 'user' && nestedResult.parent.toolUseId).toBe('call_agent');
		const agentResult = child.find(o => o.type === 'user' && o.content[0].type === 'tool_result' && o.content[0].toolUseId === 'call_agent');
		expect(agentResult && agentResult.type === 'user' && agentResult.content[0]).toMatchObject({ content: 'Found it in a.txt.', isError: false });

		// Open Code wakes the parent with the result; that run ends the turn.
		for (const event of [ev('session.execution.started', { sessionID: ROOT }), ev('session.execution.succeeded', { sessionID: ROOT })]) {
			[...turn.handle(event)];
		}
		expect(turn.outcome).toEqual({ kind: 'succeeded' });
	});

	test('ignores other sessions on the shared host', () => {
		const turn = new OpenCodeTurn(ROOT, MODEL);
		const out = run(turn, [
			ev('session.text.delta', { sessionID: 'ses_other', assistantMessageID: 'msg_x', ordinal: 0, delta: 'not ours' }),
			ev('session.execution.succeeded', { sessionID: 'ses_other' })
		]);
		expect(shape(out)).toEqual(['start']);
		expect(turn.outcome).toBeNull();
	});

	test('gives up on a retry not worth waiting for', () => {
		const turn = new OpenCodeTurn(ROOT, MODEL);
		run(turn, [
			ev('session.retry.scheduled', {
				sessionID: ROOT,
				assistantMessageID: 'msg_1',
				attempt: 1,
				at: Date.now() + 60 * 60_000,
				error: { type: 'provider.free-limit', message: 'Free usage limit reached.', status: 429 }
			})
		]);
		expect(turn.outcome).toMatchObject({ kind: 'failed', giveUp: true });
	});

	test('reports a failed execution with the provider', () => {
		const turn = new OpenCodeTurn(ROOT, MODEL);
		run(turn, [
			ev('session.execution.failed', { sessionID: ROOT, error: { type: 'provider.error', message: 'Bad key', status: 401 } })
		]);
		expect(turn.outcome).toEqual({ kind: 'failed', message: 'Bad key (status 401) [provider: acme]' });
	});
});

describe('attachmentTransport', () => {
	test('maps Open Code providers to the AI SDK package with the same attachment behaviour', () => {
		expect(attachmentTransport('@opencode/ai/providers/openai-compatible')).toBe('@ai-sdk/openai-compatible');
		expect(attachmentTransport('@opencode/ai/providers/anthropic')).toBe('@ai-sdk/anthropic');
		expect(attachmentTransport('@opencode/ai/providers/google-vertex-chat')).toBe('@ai-sdk/google-vertex');
		expect(attachmentTransport('aisdk:@ai-sdk/mistral')).toBe('@ai-sdk/mistral');
		expect(attachmentTransport(undefined)).toBeUndefined();
	});
});

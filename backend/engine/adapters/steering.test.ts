/**
 * How a run takes in what the user sends mid-turn, for the engines that start
 * one run per message (Codex, Cline, Grok Build, Pi).
 */

import { describe, it, expect } from 'bun:test';
import type { EngineOutput, UserMessage } from '$shared/types/unified';
import type { SteerDelivery } from '../types';
import { RunInbox, joinDeliveries, restartingRuns } from './steering';

const prompt = (text: string): UserMessage => ({
	type: 'user',
	createdAt: '2026-01-01T00:00:00.000Z',
	messageId: text,
	sessionId: null,
	parent: { messageId: null, sessionId: null, toolUseId: null },
	engine: { type: 'codex', provider: '', model: { id: '', name: '' }, account: { id: 0, name: '' } },
	content: [{ type: 'text', text }],
	synthetic: false
});
const delivery = (id: string, text = id): SteerDelivery => ({ id, prompt: prompt(text) });
const textOf = (message: UserMessage) => message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

const toolResult = (id: string): EngineOutput => ({
	...prompt(''),
	content: [{ type: 'tool_result', toolUseId: id, content: 'done' }]
} as EngineOutput);
const result = (): EngineOutput => ({ type: 'result', subtype: 'success', sessionId: 's', numTurns: 1, usage: null, stopReason: 'end_turn' } as unknown as EngineOutput);

/**
 * A fake engine run: yields its script, waiting at `wait` for the caller to
 * act (a step boundary), and records the prompt and whether it was stopped.
 */
function fakeEngine(scripts: Record<string, Array<EngineOutput | 'wait'>>) {
	const runs: Array<{ prompt: string; stopped: boolean }> = [];
	let release: (() => void) | null = null;
	const atBoundary = { reached: Promise.withResolvers<void>() };
	const run = async function* (turnPrompt: UserMessage, signal: AbortSignal): AsyncGenerator<EngineOutput, void, unknown> {
		const record = { prompt: textOf(turnPrompt), stopped: false };
		runs.push(record);
		signal.addEventListener('abort', () => { record.stopped = true; release?.(); }, { once: true });
		for (const step of scripts[record.prompt] ?? []) {
			if (step === 'wait') {
				atBoundary.reached.resolve();
				await new Promise<void>((resolve) => { release = resolve; });
				if (signal.aborted) throw new DOMException('aborted', 'AbortError');
				continue;
			}
			yield step;
		}
	};
	return { runs, run, atBoundary, release: () => release?.() };
}

async function collect(generator: AsyncGenerator<EngineOutput>): Promise<EngineOutput[]> {
	const outputs: EngineOutput[] = [];
	for await (const output of generator) outputs.push(output);
	return outputs;
}

describe('RunInbox', () => {
	it('hands over what was offered, in order, and refuses everything once closed', () => {
		const inbox = new RunInbox();
		let offers = 0;
		inbox.onOffer(() => offers++);
		expect(inbox.offer([delivery('a')])).toBe(true);
		expect(inbox.offer([delivery('b')])).toBe(true);
		expect(offers).toBe(2);
		expect(inbox.take().map((d) => d.id)).toEqual(['a', 'b']);
		expect(inbox.hasPending).toBe(false);

		inbox.offer([delivery('c')]);
		inbox.close();
		expect(inbox.hasPending).toBe(false);
		expect(inbox.offer([delivery('d')])).toBe(false);
		expect(offers).toBe(3);
	});
});

describe('joinDeliveries', () => {
	it('keeps a single delivery as it is and runs several as one prompt', () => {
		expect(textOf(joinDeliveries([delivery('a', 'one')]))).toBe('one');
		expect(textOf(joinDeliveries([delivery('a', 'one'), delivery('b', 'two')]))).toBe('one\n\ntwo');
	});
});

describe('restartingRuns', () => {
	it('runs the prompt once when nothing is sent meanwhile', async () => {
		const engine = fakeEngine({ first: [toolResult('t1'), result()] });
		const outputs = await collect(restartingRuns({ inbox: new RunInbox(), prompt: prompt('first'), signal: new AbortController().signal, run: engine.run }));
		expect(engine.runs).toEqual([{ prompt: 'first', stopped: false }]);
		expect(outputs.map((o) => o.type)).toEqual(['user', 'result']);
	});

	it('stops the run at a step boundary, drops its result, and runs the message from the same session', async () => {
		const engine = fakeEngine({
			first: [toolResult('t1'), 'wait', result()],
			second: [result()]
		});
		const inbox = new RunInbox();
		const generator = restartingRuns({ inbox, prompt: prompt('first'), signal: new AbortController().signal, run: engine.run });
		const collecting = collect(generator);
		await engine.atBoundary.reached.promise;
		expect(inbox.offer([delivery('d1', 'second')])).toBe(true);
		const outputs = await collecting;

		expect(engine.runs).toEqual([{ prompt: 'first', stopped: true }, { prompt: 'second', stopped: false }]);
		// The stopped run's result never shows: its turn did not end.
		expect(outputs.map((o) => o.type)).toEqual(['user', 'prompt_accepted', 'result']);
		expect(outputs[1]).toEqual({ type: 'prompt_accepted', deliveryId: 'd1' });
		expect(inbox.isClosed).toBe(true);
	});

	it('does not stop a run whose turn already ended: the message runs after it', async () => {
		const engine = fakeEngine({
			first: [result(), 'wait'],
			second: [result()]
		});
		const inbox = new RunInbox();
		const collecting = collect(restartingRuns({ inbox, prompt: prompt('first'), signal: new AbortController().signal, run: engine.run }));
		await engine.atBoundary.reached.promise;
		inbox.offer([delivery('d1', 'second')]);
		engine.release();
		const outputs = await collecting;

		expect(engine.runs).toEqual([{ prompt: 'first', stopped: false }, { prompt: 'second', stopped: false }]);
		expect(outputs.map((o) => o.type)).toEqual(['result', 'prompt_accepted', 'result']);
	});

	it('refuses a message once the last run has ended', async () => {
		const engine = fakeEngine({ first: [result()] });
		const inbox = new RunInbox();
		await collect(restartingRuns({ inbox, prompt: prompt('first'), signal: new AbortController().signal, run: engine.run }));
		expect(inbox.offer([delivery('late')])).toBe(false);
	});

	it('ends everything when the stream is stopped, without running what was sent', async () => {
		const engine = fakeEngine({ first: [toolResult('t1'), 'wait', result()] });
		const inbox = new RunInbox();
		const stream = new AbortController();
		const collecting = collect(restartingRuns({ inbox, prompt: prompt('first'), signal: stream.signal, run: engine.run }));
		await engine.atBoundary.reached.promise;
		stream.abort();
		await expect(collecting).rejects.toThrow();
		expect(engine.runs).toEqual([{ prompt: 'first', stopped: true }]);
		expect(inbox.offer([delivery('late')])).toBe(false);
	});

	it('passes on an error of a run that was not stopped', async () => {
		const run = async function* (): AsyncGenerator<EngineOutput, void, unknown> {
			yield* [];
			throw new Error('model refused');
		};
		await expect(collect(restartingRuns({ inbox: new RunInbox(), prompt: prompt('first'), signal: new AbortController().signal, run }))).rejects.toThrow('model refused');
	});
});

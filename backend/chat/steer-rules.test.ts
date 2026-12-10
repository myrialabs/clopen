/**
 * When a message sent while a turn runs may join it, and which messages can.
 */

import { describe, it, expect } from 'bun:test';
import type { EngineOutput } from '$shared/types/unified';
import { atStepBoundary, endsStep, frameSteered, joinsTurn, type TurnSettings } from './stream-manager';

const userOutput = (content: unknown[], toolUseId: string | null = null): EngineOutput => ({
	type: 'user',
	createdAt: '2026-01-01T00:00:00.000Z',
	messageId: 'm',
	sessionId: null,
	parent: { messageId: null, sessionId: null, toolUseId },
	engine: { type: 'claude-code', provider: '', model: { id: '', name: '' }, account: { id: 0, name: '' } },
	content
} as EngineOutput);
const toolResult = (id: string) => ({ type: 'tool_result', toolUseId: id, content: 'ok' });
const result = { type: 'result' } as unknown as EngineOutput;

describe('endsStep', () => {
	it('is the last tool result of a step', () => {
		expect(endsStep({ openToolUses: new Set() }, userOutput([toolResult('a')]))).toBe(true);
	});

	it('is not while another call of the step still runs', () => {
		expect(endsStep({ openToolUses: new Set(['b']) }, userOutput([toolResult('a')]))).toBe(false);
	});

	it('is not inside a sub-agent, whose Agent call is still open', () => {
		expect(endsStep({ openToolUses: new Set(['agent']) }, userOutput([toolResult('a')], 'agent'))).toBe(false);
	});

	it('is the end of a turn', () => {
		expect(endsStep({ openToolUses: new Set() }, result)).toBe(true);
	});

	it('is not text, nor a user message without a tool result', () => {
		expect(endsStep({ openToolUses: new Set() }, userOutput([{ type: 'text', text: 'hi' }]))).toBe(false);
		expect(endsStep({ openToolUses: new Set() }, { type: 'stream_event' } as unknown as EngineOutput)).toBe(false);
	});
});

describe('atStepBoundary', () => {
	it('holds between turns, while only background work runs', () => {
		expect(atStepBoundary({ status: 'active', betweenTurns: true, openToolUses: new Set() })).toBe(true);
	});

	it('does not hold mid-turn, with a call open, or once the stream is over', () => {
		expect(atStepBoundary({ status: 'active', betweenTurns: false, openToolUses: new Set() })).toBe(false);
		expect(atStepBoundary({ status: 'active', betweenTurns: true, openToolUses: new Set(['a']) })).toBe(false);
		expect(atStepBoundary({ status: 'completed', betweenTurns: true, openToolUses: new Set() })).toBe(false);
	});
});

describe('joinsTurn', () => {
	const running: TurnSettings = { engine: 'codex', modelId: 'gpt-5', accountId: 3, reasoningEffort: 'high', profileId: 7 };

	it('takes a message sent with the same settings', () => {
		expect(joinsTurn(running, { ...running })).toBe(true);
	});

	it('takes one that leaves the reasoning level and Profile to the session', () => {
		expect(joinsTurn(running, { engine: 'codex', modelId: 'gpt-5', accountId: 3 })).toBe(true);
	});

	it('turns away another engine, model, account, reasoning level or Profile', () => {
		expect(joinsTurn(running, { ...running, engine: 'claude-code' })).toBe(false);
		expect(joinsTurn(running, { ...running, modelId: 'gpt-5-mini' })).toBe(false);
		expect(joinsTurn(running, { ...running, accountId: 4 })).toBe(false);
		expect(joinsTurn(running, { ...running, reasoningEffort: 'low' })).toBe(false);
		expect(joinsTurn(running, { ...running, profileId: null })).toBe(false);
	});

	it('reads "no account" and "account 0" alike, and an explicit default level as none', () => {
		expect(joinsTurn({ engine: 'pi', modelId: 'm', accountId: undefined }, { engine: 'pi', modelId: 'm', accountId: 0 })).toBe(true);
		expect(joinsTurn({ engine: 'pi', modelId: 'm' }, { engine: 'pi', modelId: 'm', reasoningEffort: null })).toBe(true);
	});
});

describe('frameSteered', () => {
	it('marks the message and says what to do right after it, attachments kept in place', () => {
		const image = { type: 'image' as const, data: 'AAAA', mediaType: 'image/png' };
		const framed = frameSteered([{ type: 'text', text: '1+2=' }, image]);
		expect(framed[0]).toEqual({ type: 'text', text: '<message-sent-while-you-were-working>' });
		expect(framed.slice(1, 3)).toEqual([{ type: 'text', text: '1+2=' }, image]);
		const last = framed[framed.length - 1];
		expect(last.type === 'text' && last.text).toContain('carry on with that request');
	});
});

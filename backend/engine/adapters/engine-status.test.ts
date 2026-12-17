/**
 * Every engine says "I am retrying" in its own dialect. Each adapter must turn
 * that into the one `engine_status` shape (adapter-contract §2.3a), so the
 * chat can show the same line whichever engine is running. The native payloads
 * below are the ones the SDKs were observed emitting against a provider that
 * answered 429 / 503.
 */

import { describe, expect, test } from 'bun:test';
import type { EngineOutput, MessageEngine } from '$shared/types/unified';
import { createSdkMessageConverter as createClaudeConverter } from './claude/message-converter';
import { convertReconnectNotice, createCodexState } from './codex/message-converter';
import { readRetryInfo } from './qwen/message-converter';
import { convertTurnRetry, createStreamConverterState, recordCallFailure } from './copilot/message-converter';
import { createPiMessageConverter } from './pi/message-converter';
import { createClineMessageConverter } from './cline/message-converter';
import { createGrokBuildMessageConverter, GrokBuildRunFailedError } from './grok-build/message-converter';

const engine: MessageEngine = {
	type: 'pi',
	provider: 'p',
	model: { id: 'm', name: 'm' },
	account: { id: 0, name: '' }
};

function retryOf(outputs: EngineOutput[] | EngineOutput | null) {
	const list = Array.isArray(outputs) ? outputs : outputs ? [outputs] : [];
	expect(list).toHaveLength(1);
	const [out] = list;
	expect(out.type).toBe('engine_status');
	return out.type === 'engine_status' ? out.status : null;
}

describe('adapters map their native retry signal to engine_status', () => {
	test('Claude system/api_retry', () => {
		const convert = createClaudeConverter();
		const status = retryOf([...convert({
			type: 'system', subtype: 'api_retry', attempt: 3, max_retries: 10, retry_delay_ms: 2_000,
			error_status: 429, error: 'rate_limit', session_id: 's', uuid: 'u'
		} as never)]);
		expect(status).toMatchObject({ kind: 'retrying', attempt: 3, maxAttempts: 10, reason: 'Rate limited' });
		expect(status?.retryAt).toBeGreaterThan(Date.now());
	});

	test('Claude api_retry with no HTTP response', () => {
		const convert = createClaudeConverter();
		const status = retryOf([...convert({
			type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 600,
			error_status: null, error: 'unknown', no_response: { waited_ms: 360_000, retry_wait_ms: 360_000 },
			session_id: 's', uuid: 'u'
		} as never)]);
		expect(status?.reason).toBe('No response from the provider');
	});

	test('Codex "Reconnecting... n/m" is a retry, not a failure', () => {
		const state = createCodexState('thread', 'gpt');
		const status = retryOf(convertReconnectNotice(
			'Reconnecting... 2/5 (unexpected status 503 Service Unavailable: upstream overloaded, url: http://x/v1/responses)',
			state
		));
		expect(status).toMatchObject({ attempt: 2, maxAttempts: 5, reason: 'Provider overloaded' });
		expect(retryOf(convertReconnectNotice('Reconnecting... 1/5', state))?.reason).toBe('Connection problem');
	});

	test('Codex: a real error is still an error', () => {
		const state = createCodexState('thread', 'gpt');
		expect(convertReconnectNotice('exceeded retry limit, last status: 429 Too Many Requests', state)).toBeNull();
		expect(convertReconnectNotice('unexpected status 401 Unauthorized', state)).toBeNull();
	});

	test('Qwen system/retry', () => {
		const msg = {
			type: 'system', subtype: 'retry', session_id: 's', uuid: 'u', parent_tool_use_id: null,
			data: { reason: 'retry', attempt: 1, maxRetries: 10, delayMs: 60_000, discardedToolCalls: 0, preserveText: false }
		};
		expect(readRetryInfo(msg as never)).toEqual({ sessionId: 's', attempt: 1, maxRetries: 10, delayMs: 60_000 });
		// The restart of the retried attempt carries no attempt and is not a new retry.
		expect(readRetryInfo({ ...msg, data: { reason: 'retry', discardedToolCalls: 0, preserveText: false } } as never)).toBeNull();
		expect(readRetryInfo({ ...msg, data: { reason: 'model_fallback' } } as never)).toBeNull();
	});

	test('Copilot model.call_failure + model.turn_retry', () => {
		const state = createStreamConverterState('s', 'm');
		recordCallFailure({ statusCode: 429, errorMessage: '{"type":"rate_limit_error","message":"Rate limit exceeded"}' }, state);
		expect(retryOf(convertTurnRetry(state))).toMatchObject({ attempt: 1, maxAttempts: null, reason: 'Rate limited' });
		expect(retryOf(convertTurnRetry(state))?.attempt).toBe(2);
	});

	test('Pi auto_retry_start', () => {
		const converter = createPiMessageConverter({ engine, sessionId: 's' });
		const status = retryOf(converter.convert({
			type: 'auto_retry_start', attempt: 2, maxAttempts: 3, delayMs: 2_000, errorMessage: '503 upstream overloaded'
		} as never));
		expect(status).toMatchObject({ attempt: 2, maxAttempts: 3, reason: 'Provider overloaded' });
	});

	test('Cline status-notice (provider_error_retry only)', () => {
		const converter = createClineMessageConverter({ engine, sessionId: 's' } as never);
		const status = retryOf(converter.convert({
			type: 'status-notice', message: 'provider error — retrying (attempt 1/3)',
			metadata: { kind: 'provider_error_retry', attempt: 1, maxRetries: 3, delayMs: 1_000, providerError: 'Rate limit exceeded' }
		} as never));
		expect(status).toMatchObject({ attempt: 1, maxAttempts: 3, reason: 'Rate limited' });
		expect(converter.convert({
			type: 'status-notice', message: 'context window exceeded — compacting and retrying',
			metadata: { kind: 'context_overflow_recovery' }
		} as never)).toEqual([]);
	});
});

describe('Grok Build run results', () => {
	test('a run that ends in error fails the turn instead of reporting success', () => {
		const converter = createGrokBuildMessageConverter({ engine, sessionId: 's' });
		let thrown: unknown;
		try {
			converter.finalize({ id: 'r', status: 'error', error: { message: 'Rate limit exceeded' } } as never);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(GrokBuildRunFailedError);
		expect((thrown as Error).message).toBe('Rate limit exceeded');
	});

	test('a finished run still reports success', () => {
		const converter = createGrokBuildMessageConverter({ engine, sessionId: 's' });
		const out = converter.finalize({ id: 'r', status: 'finished' } as never);
		expect(out.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
	});
});

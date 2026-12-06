import { describe, expect, test } from 'bun:test';

import {
	RETRY_WAIT_LIMIT_MS,
	describeEngineActivity,
	describeProviderError,
	engineRetryStatus,
	formatWaitDuration,
	isUsageLimitError,
	providerErrorDetail,
	readableProviderError,
	rejectedRequestKind,
	retryGiveUpMessage,
	retryStopMessage
} from './engine-status';

// What Cloudflare Workers AI answers through Open Code (captured live).
const CLOUDFLARE_PLAN = 'Forbidden: {"errors":[{"message":"AiError: Model @cf/deepseek-ai/deepseek-v4.1-flash-1017 is not available on the Workers Free plan: Model @cf/deepseek-ai/deepseek-v4.1-flash-1017 is not available on the Workers Free plan. Upgrade to access this model: https://dash.cloudflare.com/?to=/:account/workers/plans (fac3da7f-b395-41e2-a9a3-5af0e55bc99c)","code":5035}],"success":false,"result":{},"messages":[]}';
const CLOUDFLARE_BAD_INPUT = 'Bad Request: {"errors":[{"message":"AiError: Bad input: Error: oneOf at \'/\' not met, 0 matches: required properties at \'/\' are \'prompt\'","code":5006}],"success":false,"result":{},"messages":[]}';

describe('formatWaitDuration', () => {
	test('seconds, minutes, hours', () => {
		expect(formatWaitDuration(0)).toBe('0s');
		expect(formatWaitDuration(45_000)).toBe('45s');
		expect(formatWaitDuration(65_000)).toBe('1m 05s');
		expect(formatWaitDuration(3_600_000)).toBe('1h 0m');
	});

	test('never negative', () => {
		expect(formatWaitDuration(-5_000)).toBe('0s');
	});
});

describe('providerErrorDetail', () => {
	test('reads the message out of a JSON error body', () => {
		expect(providerErrorDetail('{"error":{"message":"Rate limit exceeded"}}')).toBe('Rate limit exceeded');
		expect(providerErrorDetail('{"type":"overloaded_error","message":"upstream overloaded"}')).toBe('upstream overloaded');
	});

	test('reads Cloudflare\'s errors array behind the HTTP reason, tidied', () => {
		expect(providerErrorDetail(CLOUDFLARE_PLAN)).toBe('Model @cf/deepseek-ai/deepseek-v4.1-flash-1017 is not available on the Workers Free plan. Upgrade to access this model: https://dash.cloudflare.com/?to=/:account/workers/plans');
		expect(providerErrorDetail(CLOUDFLARE_BAD_INPUT)).toStartWith('Bad input: Error: oneOf');
	});

	test('keeps plain text, first line only', () => {
		expect(providerErrorDetail('Free usage limit reached.\nmore')).toBe('Free usage limit reached.');
		expect(providerErrorDetail(null)).toBe('');
	});
});

describe('describeProviderError', () => {
	// The shapes below are what the SDKs actually hand over (see adapter tests).
	test('rate limits — by status, code or wording', () => {
		expect(describeProviderError('rate_limit', 429)).toBe('Rate limited');
		expect(describeProviderError('exceeded retry limit, last status: 429 Too Many Requests')).toBe('Rate limited');
	});

	test('an exhausted quota wins over the 429 it arrives with', () => {
		expect(describeProviderError('Free usage limit reached. Subscribe to keep going', 429)).toBe('Usage limit reached');
	});

	test('authentication — Codex retries even a 401', () => {
		expect(describeProviderError('unexpected status 401 Unauthorized: Incorrect API key provided')).toBe('Authentication failed');
		expect(describeProviderError('denied', 403)).toBe('Access denied');
	});

	test('a model the plan does not include, and a rejected request', () => {
		expect(describeProviderError(CLOUDFLARE_PLAN)).toBe('Model not available on this account');
		expect(describeProviderError(CLOUDFLARE_BAD_INPUT)).toBe('Request rejected by the provider');
		expect(describeProviderError('unexpected status 400 Bad Request: invalid tool schema')).toBe('Request rejected by the provider');
	});

	test('overload and server errors', () => {
		expect(describeProviderError('overloaded', 503)).toBe('Provider overloaded');
		expect(describeProviderError('server_error', 500)).toBe('Provider error (500)');
	});

	test('no response and dropped connections', () => {
		expect(describeProviderError('Provider response headers timed out after 300000ms')).toBe('No response from the provider');
		expect(describeProviderError('no response', null)).toBe('No response from the provider');
		expect(describeProviderError('Cannot connect to API: Unable to connect')).toBe('Connection problem');
		expect(describeProviderError('stream disconnected')).toBe('Connection problem');
	});

	test('anything else is the provider message, trimmed', () => {
		expect(describeProviderError('Model is warming up')).toBe('Model is warming up');
		expect(describeProviderError('unknown')).toBe('Request failed');
		expect(describeProviderError('x'.repeat(200)).length).toBe(118);
	});
});

describe('isUsageLimitError', () => {
	test('matches quota exhaustion, not plain rate limits', () => {
		expect(isUsageLimitError('Free usage limit reached')).toBe(true);
		expect(isUsageLimitError('insufficient_quota')).toBe(true);
		expect(isUsageLimitError('Free promotion has ended for DeepSeek V4')).toBe(true);
		expect(isUsageLimitError('Rate limit exceeded')).toBe(false);
	});
});

describe('rejectedRequestKind', () => {
	test('Cloudflare: plan restriction is a model problem, bad input a request problem', () => {
		// Both bodies carry a 5xxx code ("5035", "5006") that Open Code mistakes for a 503.
		expect(rejectedRequestKind(CLOUDFLARE_PLAN)).toBe('model');
		expect(rejectedRequestKind(CLOUDFLARE_BAD_INPUT)).toBe('request');
	});

	test('by status when the SDK reports one', () => {
		expect(rejectedRequestKind('denied', 403)).toBe('access');
		expect(rejectedRequestKind('nope', 404)).toBe('model');
		expect(rejectedRequestKind('invalid', 422)).toBe('request');
	});

	test('worth retrying: 401, 429, 5xx, and a 403 that is a rate limit', () => {
		expect(rejectedRequestKind('unexpected status 401 Unauthorized')).toBeNull();
		expect(rejectedRequestKind('rate_limit', 429)).toBeNull();
		expect(rejectedRequestKind('server_error', 500)).toBeNull();
		expect(rejectedRequestKind('You have exceeded a secondary rate limit', 403)).toBeNull();
		expect(rejectedRequestKind('Model is temporarily not available, try again later')).toBeNull();
	});
});

describe('rejectedRequestKind across providers', () => {
	// Error bodies as each provider documents them, the way SDKs pass them on.
	test.each([
		['OpenAI model_not_found', '{"error":{"message":"The model `gpt-9` does not exist or you do not have access to it.","type":"invalid_request_error","code":"model_not_found"}}', 404, 'model'],
		['Anthropic not_found_error', '{"type":"error","error":{"type":"not_found_error","message":"model: claude-9"}}', 404, 'model'],
		['Ollama model not found', "model 'llama9' not found", null, 'model'],
		['Gemini invalid key as 400', '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}', 400, 'access'],
		['Groq request too large', '{"error":{"message":"Request too large for model","type":"invalid_request_error"}}', 413, 'request'],
		['Mistral validation error', '{"object":"error","message":"Input should be a valid list","type":"invalid_request_message_error"}', 422, 'request'],
		['Codex reconnect cause', 'unexpected status 400 Bad Request: {"detail":"Unsupported parameter"}', null, 'request'],
		['OpenAI-compatible 429', '{"error":{"message":"Rate limit reached for requests"}}', 429, null],
		['Anthropic overloaded', '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', 529, null],
		['Copilot secondary rate limit', 'You have exceeded a secondary rate limit', 403, null],
		['Codex 401 (sign-in renewed by the engine)', 'unexpected status 401 Unauthorized: Incorrect API key provided', 401, null],
	] as const)('%s', (_name, raw, status, kind) => {
		expect(rejectedRequestKind(raw, status)).toBe(kind);
	});

	test('a used-up balance stops as a usage limit', () => {
		expect(retryStopMessage({ error: '{"error":{"message":"Insufficient credits. Add more using https://openrouter.ai/credits"}}', httpStatus: 402 })).toStartWith('Usage limit reached');
		expect(retryStopMessage({ error: '{"error":{"message":"Insufficient Balance"}}', httpStatus: 402 })).toStartWith('Usage limit reached');
	});
});

describe('retryStopMessage', () => {
	test('explains each final failure and keeps the provider message', () => {
		expect(retryStopMessage({ error: CLOUDFLARE_PLAN })).toStartWith('This model is not available on this account');
		expect(retryStopMessage({ error: CLOUDFLARE_PLAN })).toContain('not available on the Workers Free plan');
		expect(retryStopMessage({ error: CLOUDFLARE_BAD_INPUT })).toStartWith('The provider rejected the request');
		expect(retryStopMessage({ error: 'denied', httpStatus: 403 })).toStartWith('The provider refused access');
		expect(retryStopMessage({ error: 'Free usage limit reached.' })).toStartWith('Usage limit reached');
	});

	test('null for a retry worth waiting for', () => {
		expect(retryStopMessage({ error: 'rate_limit', httpStatus: 429 })).toBeNull();
		expect(retryStopMessage({ error: 'overloaded', httpStatus: 529 })).toBeNull();
	});
});

describe('readableProviderError', () => {
	test('swaps a raw body for its message and keeps the status', () => {
		expect(readableProviderError(`${CLOUDFLARE_PLAN} (status 403) [provider: cloudflare-workers-ai]`))
			.toBe('Model @cf/deepseek-ai/deepseek-v4.1-flash-1017 is not available on the Workers Free plan. Upgrade to access this model: https://dash.cloudflare.com/?to=/:account/workers/plans (status 403) [provider: cloudflare-workers-ai]');
	});

	test('leaves text without a body alone', () => {
		expect(readableProviderError('Claude Code process exited with code 1')).toBe('Claude Code process exited with code 1');
	});
});

describe('engineRetryStatus', () => {
	test('carries giveUp for a failure no retry fixes, on every engine', () => {
		expect(engineRetryStatus('s', { attempt: 1, error: CLOUDFLARE_PLAN }).giveUp).toStartWith('This model is not available');
		expect(engineRetryStatus('s', { attempt: 1, error: 'rate_limit', httpStatus: 429 }).giveUp).toBeNull();
	});

	test('turns a delay into an absolute retry time', () => {
		const before = Date.now();
		const event = engineRetryStatus('s1', { attempt: 2, maxAttempts: 10, delayMs: 5_000, error: 'rate_limit', httpStatus: 429 });
		expect(event.type).toBe('engine_status');
		expect(event.sessionId).toBe('s1');
		expect(event.status).toMatchObject({ kind: 'retrying', attempt: 2, maxAttempts: 10, reason: 'Rate limited' });
		expect(event.status.retryAt).toBeGreaterThanOrEqual(before + 5_000);
	});

	test('a timestamp is kept as is; unknowns stay null', () => {
		expect(engineRetryStatus('s', { retryAt: 123 }).status).toEqual({
			kind: 'retrying', attempt: null, maxAttempts: null, retryAt: 123, reason: 'Request failed'
		});
	});
});

describe('retryGiveUpMessage', () => {
	test('waits through an ordinary retry', () => {
		expect(retryGiveUpMessage({ delayMs: 30_000, error: 'Rate limited' })).toBeNull();
		expect(retryGiveUpMessage({ delayMs: RETRY_WAIT_LIMIT_MS, error: 'Rate limited' })).toBeNull();
	});

	test('gives up on a delay past the limit, naming it', () => {
		const message = retryGiveUpMessage({ delayMs: 3_600_000, error: 'Rate limited, retry later' });
		expect(message).toStartWith('Rate limited: the provider asked to wait 1h 0m');
		expect(message).toContain('Rate limited, retry later');
	});

	test('gives up on an exhausted quota whatever the delay', () => {
		const message = retryGiveUpMessage({ delayMs: 2_000, error: 'Free usage limit reached.' });
		expect(message).toStartWith('Usage limit reached');
		expect(message).toContain('Free usage limit reached.');
	});
});

describe('describeEngineActivity', () => {
	const now = 1_000_000;

	test('a retry with its count and countdown', () => {
		expect(describeEngineActivity({ kind: 'retrying', attempt: 3, maxAttempts: 10, retryAt: now + 17_000, reason: 'Rate limited' }, now))
			.toBe('Rate limited, retrying (attempt 3 of 10) in 17s');
	});

	test('a retry that is due, or whose budget is unknown', () => {
		expect(describeEngineActivity({ kind: 'retrying', attempt: 2, maxAttempts: null, retryAt: now - 1, reason: 'Provider overloaded' }, now))
			.toBe('Provider overloaded, retrying (attempt 2) now');
		expect(describeEngineActivity({ kind: 'retrying', attempt: null, maxAttempts: null, retryAt: null, reason: 'Connection problem' }, now))
			.toBe('Connection problem, retrying now');
	});

	test('silence with the time since the last output', () => {
		expect(describeEngineActivity({ kind: 'silent', since: now - 65_000 }, now)).toBe('No response from the model for 1m 05s');
	});
});

describe('UI copy', () => {
	test('never uses an em dash', () => {
		const now = 1_000_000;
		const lines = [
			describeEngineActivity({ kind: 'retrying', attempt: 3, maxAttempts: 10, retryAt: now + 5_000, reason: 'Rate limited' }, now),
			describeEngineActivity({ kind: 'silent', since: now - 50_000 }, now),
			retryGiveUpMessage({ delayMs: 3_600_000, error: 'Rate limited' }),
			retryGiveUpMessage({ error: 'Free usage limit reached' })
		];
		for (const line of lines) expect(line).not.toContain('—');
	});
});

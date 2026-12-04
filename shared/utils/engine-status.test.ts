import { describe, expect, test } from 'bun:test';

import {
	RETRY_WAIT_LIMIT_MS,
	describeEngineActivity,
	describeProviderError,
	engineRetryStatus,
	formatWaitDuration,
	isUsageLimitError,
	providerErrorDetail,
	retryGiveUpMessage
} from './engine-status';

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
		expect(describeProviderError('denied', 403)).toBe('Authentication failed');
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

describe('engineRetryStatus', () => {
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

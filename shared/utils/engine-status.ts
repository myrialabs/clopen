/**
 * Engine activity status — the single vocabulary every adapter, the stream
 * manager and the chat use to say why a turn is not progressing.
 *
 * Each SDK reports a retry in its own shape; each adapter maps that shape onto
 * `engineRetryStatus(...)` and nothing else. The wording the user reads, the
 * point at which waiting stops making sense, and the reason labels all live
 * here, so a new engine gets the same behaviour by calling these helpers instead
 * of inventing its own strings. See backend/engine/docs/adapter-contract.md §2.3a.
 */

import type { EngineActivityStatus, EngineStatusEvent } from '$shared/types/unified/stream';

/**
 * How long a turn may produce nothing before the chat says so. Long enough that
 * a model thinking before its first token never trips it, short enough that a
 * provider which never answers is visible well before anyone gives up on it.
 */
export const ENGINE_SILENCE_MS = 45_000;

/**
 * The longest retry delay worth waiting through. An engine that is told to
 * wait longer (a `retry-after` of an hour from an exhausted free tier) would
 * otherwise sit silently for that long; adapters whose SDK accepts such a
 * delay stop the run instead and report it (see `retryGiveUpMessage`).
 */
export const RETRY_WAIT_LIMIT_MS = 60_000;

/** "45s", "1m 05s", "2h 10m". */
export function formatWaitDuration(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, '0')}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Pull the human message out of a provider error that may arrive as raw JSON
 * (`{"error":{"message":"…"}}`, `{"type":"…","message":"…"}`) or as plain text.
 */
export function providerErrorDetail(raw: string | null | undefined): string {
	const text = (raw ?? '').trim();
	if (!text) return '';
	if (text.startsWith('{')) {
		try {
			const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
			const nested = parsed.error;
			const message = typeof nested === 'object' && nested && 'message' in nested
				? (nested as { message?: unknown }).message
				: typeof nested === 'string' ? nested : parsed.message;
			if (typeof message === 'string' && message.trim()) return message.trim();
		} catch { /* not JSON after all */ }
	}
	return text.split('\n')[0].trim();
}

const USAGE_LIMIT_PATTERN = /usage limit|insufficient_quota|quota (?:exceeded|exhausted|reached)|exceeded your (?:current )?quota|credit limit|out of credits|billing|free promotion has ended/i;

/**
 * Whether an error says the account or free tier is used up. Retrying cannot
 * fix that within any reasonable wait — only a reset, another model or another
 * account can.
 */
export function isUsageLimitError(raw: string | null | undefined): boolean {
	return USAGE_LIMIT_PATTERN.test(raw ?? '');
}

/**
 * Short label for why a model request failed, from whatever the SDK handed
 * over: an HTTP status, an error code ("rate_limit", "overloaded"), a message.
 */
export function describeProviderError(raw: string | null | undefined, httpStatus?: number | null): string {
	const text = raw ?? '';
	if (isUsageLimitError(text)) return 'Usage limit reached';
	if (httpStatus === 401 || httpStatus === 403 || /unauthorized|forbidden|invalid api key|incorrect api key/i.test(text)) return 'Authentication failed';
	if (httpStatus === 429 || /rate.?limit|too many requests/i.test(text)) return 'Rate limited';
	if (httpStatus === 529 || httpStatus === 503 || /overload|unavailable|capacity/i.test(text)) return 'Provider overloaded';
	if (/timed? ?out|no response|did not respond|headers timed out/i.test(text)) return 'No response from the provider';
	if (/connect|econnreset|econnrefused|socket|network|disconnected|fetch failed|transport/i.test(text)) return 'Connection problem';
	if (httpStatus && httpStatus >= 500) return `Provider error (${httpStatus})`;
	const detail = providerErrorDetail(text);
	if (!detail || /^unknown$/i.test(detail)) return 'Request failed';
	return detail.length > 120 ? `${detail.slice(0, 117)}…` : detail;
}

export interface EngineRetryInput {
	/** 1-based attempt about to run. */
	attempt?: number | null;
	maxAttempts?: number | null;
	/** Delay until the next attempt, when the SDK reports a delay. */
	delayMs?: number | null;
	/** Absolute time of the next attempt, when the SDK reports a timestamp. */
	retryAt?: number | null;
	/** Whatever the SDK says failed — message, code, or raw JSON body. */
	error?: string | null;
	httpStatus?: number | null;
}

/** Build the one retry event every adapter emits. */
export function engineRetryStatus(sessionId: string, input: EngineRetryInput): EngineStatusEvent {
	const retryAt = input.retryAt ?? (input.delayMs != null ? Date.now() + input.delayMs : null);
	return {
		type: 'engine_status',
		sessionId,
		status: {
			kind: 'retrying',
			attempt: input.attempt ?? null,
			maxAttempts: input.maxAttempts ?? null,
			retryAt,
			reason: describeProviderError(input.error, input.httpStatus)
		}
	};
}

/**
 * For SDKs that would honour any retry delay, however long: the error to end
 * the turn with instead of waiting, or null when the retry is worth waiting for.
 *
 * Gives up when the account is out of quota (no wait helps) or when the next
 * attempt is further away than `RETRY_WAIT_LIMIT_MS`.
 */
export function retryGiveUpMessage(input: { delayMs?: number | null; error?: string | null; httpStatus?: number | null }): string | null {
	const detail = providerErrorDetail(input.error);
	const suffix = detail ? ` Provider message: ${detail}` : '';
	if (isUsageLimitError(input.error)) {
		return `Usage limit reached. Retrying will not help until it resets, so switch to another model or account, or try again later.${suffix}`;
	}
	if (input.delayMs != null && input.delayMs > RETRY_WAIT_LIMIT_MS) {
		const reason = describeProviderError(input.error, input.httpStatus);
		return `${reason}: the provider asked to wait ${formatWaitDuration(input.delayMs)} before retrying, so the request was stopped instead of waiting silently. Try again later or switch to another model.${suffix}`;
	}
	return null;
}

/**
 * The line the chat shows for a stuck turn. `now` is the caller's clock tick.
 *
 * Plain punctuation only (no em dash): this is UI copy, and it has to read
 * the same on every engine — "Rate limited, retrying (attempt 3 of 10) in 17s".
 */
export function describeEngineActivity(status: EngineActivityStatus, now: number): string {
	if (status.kind === 'silent') {
		return `No response from the model for ${formatWaitDuration(now - status.since)}`;
	}
	const count = status.attempt != null
		? ` (attempt ${status.attempt}${status.maxAttempts != null ? ` of ${status.maxAttempts}` : ''})`
		: '';
	const when = status.retryAt != null && status.retryAt > now
		? ` in ${formatWaitDuration(status.retryAt - now)}`
		: ' now';
	return `${status.reason}, retrying${count}${when}`;
}

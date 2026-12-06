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

/** The message inside a parsed provider error body, in any of the shapes providers use. */
function messageOfBody(parsed: unknown): string | null {
	if (!parsed || typeof parsed !== 'object') return null;
	const body = parsed as { message?: unknown; error?: unknown; errors?: unknown; detail?: unknown };
	const nested = body.error;
	if (typeof nested === 'string' && nested.trim()) return nested;
	if (nested && typeof nested === 'object' && typeof (nested as { message?: unknown }).message === 'string') {
		return (nested as { message: string }).message;
	}
	// Cloudflare: `{"errors":[{"message":"…","code":5035}],"success":false}`.
	if (Array.isArray(body.errors)) {
		const first = body.errors.find(e => e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string');
		if (first) return (first as { message: string }).message;
	}
	if (typeof body.message === 'string') return body.message;
	if (typeof body.detail === 'string') return body.detail;
	return null;
}

/**
 * Tidy a provider's message: drop the error class names SDKs prepend
 * ("AiError: AiError: …"), the request id some append ("(fac3da7f-…)"), and
 * the repeat Cloudflare writes ("Model X is not available: Model X is not
 * available. Upgrade…").
 */
function tidyProviderMessage(message: string): string {
	let text = message.trim().replace(/^(?:[A-Za-z]*Error:\s*)+/, '');
	text = text.replace(/\s*\((?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)\s*$/i, '');
	const repeat = /^(.{12,}?): \1(.*)$/s.exec(text);
	if (repeat) text = repeat[1] + repeat[2];
	return text.trim();
}

/** The JSON body inside an error string ("Forbidden: {…}"), parsed; null when there is none. */
function embeddedBody(text: string): { parsed: unknown; start: number; end: number } | null {
	const start = text.indexOf('{');
	const end = text.lastIndexOf('}');
	if (start === -1 || end <= start) return null;
	try {
		return { parsed: JSON.parse(text.slice(start, end + 1)), start, end };
	} catch {
		return null;
	}
}

/**
 * Pull the human message out of a provider error that may arrive as raw JSON
 * (`{"error":{"message":"…"}}`, `{"type":"…","message":"…"}`, Cloudflare's
 * `{"errors":[{"message":"…"}]}`), as JSON behind the HTTP reason
 * ("Bad Request: {…}"), or as plain text.
 */
export function providerErrorDetail(raw: string | null | undefined): string {
	const text = (raw ?? '').trim();
	if (!text) return '';
	const body = embeddedBody(text);
	const message = body ? messageOfBody(body.parsed) : null;
	if (message?.trim()) return tidyProviderMessage(message);
	return tidyProviderMessage(text.split('\n')[0]);
}

/**
 * An error string with any raw JSON body replaced by the message inside it,
 * keeping what surrounds it: `Forbidden: {"errors":[…]} (status 403)` reads
 * `Model … is not available on the Workers Free plan. Upgrade… (status 403)`.
 */
export function readableProviderError(raw: string): string {
	const body = embeddedBody(raw);
	const message = body ? messageOfBody(body.parsed) : null;
	if (!body || !message?.trim()) return raw;
	// The HTTP reason in front of the body ("Forbidden: ") says less than the message.
	const before = raw.slice(0, body.start).replace(/(?:^|\s)[A-Z][A-Za-z ]{2,40}:\s*$/, '').trim();
	const after = raw.slice(body.end + 1).trim();
	return [before, tidyProviderMessage(message), after].filter(Boolean).join(' ');
}

const USAGE_LIMIT_PATTERN = /usage limit|insufficient_quota|quota (?:exceeded|exhausted|reached)|exceeded your (?:current )?quota|credit limit|out of credits|insufficient (?:balance|credits?|funds)|payment required|billing|free promotion has ended/i;

/** The account cannot use this model at all: not on its plan, not granted, or no such model. */
const MODEL_ACCESS_PATTERN = /not available (?:on|in|for) (?:the |your |this )?[\w -]*plan|upgrade to access|(?:does not|doesn't|do not) have access to (?:the |this )?model|model[_ ]not[_ ]found|no such model|unknown model|model (?:\S+ )?(?:does not exist|not found|is not supported|is not available)|not a valid model|unsupported model/i;

/** A key the provider does not accept. */
const INVALID_KEY_PATTERN = /api[ _-]?key (?:is )?(?:not valid|invalid|expired|revoked)|invalid[ _-]api[ _-]key|incorrect api key/i;

/** Wording that marks a failure as transient even when its status looks final (GitHub's secondary rate limit is a 403). */
const TRANSIENT_PATTERN = /rate.?limit|too many requests|overload|temporarily|try again|timed? ?out|capacity/i;

/** HTTP reason phrases SDKs put in front of a body when they report no status ("Bad Request: {…}"). */
const REJECTED_REASON_PATTERN = /^(?:[A-Za-z]*Error:\s*)*(Bad Request|Forbidden|Not Found|Payment Required|Unprocessable Entity|Request Entity Too Large|Method Not Allowed)\b|\bstatus:? (400|402|403|404|413|422)\b/i;

/** Statuses no retry changes. 401 is left out: engines renew a sign-in and try again. */
const REJECTED_STATUSES = new Set([400, 402, 403, 404, 405, 413, 422]);

export type RejectedRequestKind = 'model' | 'access' | 'request';

/**
 * Whether the provider refused the request for a reason that retrying cannot
 * change: the model is not available to the account ('model'), the key may
 * not do this ('access', a 403), or the request itself is malformed for this
 * provider ('request', a 400 / 422). Null for anything worth retrying.
 */
export function rejectedRequestKind(raw: string | null | undefined, httpStatus?: number | null): RejectedRequestKind | null {
	const text = raw ?? '';
	if (TRANSIENT_PATTERN.test(providerErrorDetail(text))) return null;
	if (MODEL_ACCESS_PATTERN.test(text)) return 'model';
	// A bad key reported as something other than 401 (Gemini answers 400
	// "API key not valid") is not renewed by a retry either.
	if (httpStatus !== 401 && INVALID_KEY_PATTERN.test(text)) return 'access';
	const reason = REJECTED_REASON_PATTERN.exec(text);
	const status = httpStatus ?? (reason?.[2] ? Number(reason[2]) : null);
	const phrase = reason?.[1]?.toLowerCase() ?? null;
	if (status === 404 || phrase === 'not found') return 'model';
	if (status === 403 || phrase === 'forbidden') return 'access';
	if ((status != null && REJECTED_STATUSES.has(status)) || phrase) return 'request';
	return null;
}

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
	if (MODEL_ACCESS_PATTERN.test(text)) return 'Model not available on this account';
	if (httpStatus === 429 || /rate.?limit|too many requests/i.test(text)) return 'Rate limited';
	if (httpStatus === 401 || /unauthorized|invalid api key|incorrect api key|authentication failed/i.test(text)) return 'Authentication failed';
	const rejected = rejectedRequestKind(text, httpStatus);
	if (rejected === 'access') return 'Access denied';
	if (rejected === 'model') return 'Model not found';
	if (rejected === 'request') return 'Request rejected by the provider';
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

/**
 * Build the one retry event every adapter emits. It carries `giveUp` when
 * the failure is one no retry can fix (see `retryStopMessage`); the stream
 * manager ends the turn with it, whichever engine is retrying.
 */
export function engineRetryStatus(sessionId: string, input: EngineRetryInput): EngineStatusEvent {
	const retryAt = input.retryAt ?? (input.delayMs != null ? Date.now() + input.delayMs : null);
	return {
		type: 'engine_status',
		sessionId,
		giveUp: retryStopMessage(input),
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
 * The error to end the turn with when no retry can fix the failure, else null.
 * Applies to every engine: the account is out of quota, the model is not
 * available to it, the key may not do this, or the provider rejected the
 * request itself. Plain punctuation only (UI copy).
 */
export function retryStopMessage(input: { error?: string | null; httpStatus?: number | null }): string | null {
	const detail = providerErrorDetail(input.error);
	const suffix = detail ? ` Provider message: ${detail}` : '';
	if (isUsageLimitError(input.error)) {
		return `Usage limit reached. Retrying will not help until it resets, so switch to another model or account, or try again later.${suffix}`;
	}
	switch (rejectedRequestKind(input.error, input.httpStatus)) {
		case 'model':
			return `This model is not available on this account, so the request was stopped instead of retrying. Switch to another model, or use an account whose plan includes it.${suffix}`;
		case 'access':
			return `The provider refused access, so the request was stopped instead of retrying. Check the key's permissions or the account's plan, or switch to another model or account.${suffix}`;
		case 'request':
			return `The provider rejected the request, so it was stopped instead of retrying. This model may not support something the request needs; try another model.${suffix}`;
		default:
			return null;
	}
}

/**
 * For SDKs that would honour any retry delay, however long: the error to end
 * the turn with instead of waiting, or null when the retry is worth waiting for.
 *
 * Gives up on everything `retryStopMessage` does, and when the next attempt
 * is further away than `RETRY_WAIT_LIMIT_MS`.
 */
export function retryGiveUpMessage(input: { delayMs?: number | null; error?: string | null; httpStatus?: number | null }): string | null {
	const stop = retryStopMessage(input);
	if (stop) return stop;
	if (input.delayMs != null && input.delayMs > RETRY_WAIT_LIMIT_MS) {
		const detail = providerErrorDetail(input.error);
		const suffix = detail ? ` Provider message: ${detail}` : '';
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

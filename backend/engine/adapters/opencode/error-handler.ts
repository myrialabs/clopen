/**
 * Open Code error handler.
 *
 * Mirrors the Claude/Codex/Qwen pattern: swallow abort errors and surface a
 * sanitised message. Open Code 2 reports a failed step or turn as a structured
 * error — `{ type, message, status?, response?: { body } }` — and an API call it
 * rejects as an Error carrying a `_tag`. Both are turned into one readable line
 * here, in the same `<message> (status N) [provider: id]` form the shared
 * provider-error helpers (shared/utils/engine-status.ts) parse.
 */

import type { SessionStructuredError } from '@opencode/client';

/** The provider's own words from a response body, when it has some. */
function bodyMessage(body: string): string | null {
	try {
		const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
		if (typeof parsed.error === 'string') return parsed.error;
		return parsed.error?.message || parsed.message || null;
	} catch {
		return body.trim() || null;
	}
}

/**
 * One readable line for a structured Open Code error.
 *
 * Open Code's own `message` is preferred: it is written for a person ("Free
 * usage limit reached. Connect a provider…"), while the response body is the
 * provider's raw reply.
 */
export function formatSessionError(error: SessionStructuredError | undefined, providerId?: string): string {
	if (!error) return 'Unknown Open Code error';
	let message = error.message || (error.response?.body ? bodyMessage(error.response.body) : null) || error.type || 'Unknown Open Code error';
	if (error.status) message += ` (status ${error.status})`;
	if (providerId) message += ` [provider: ${providerId}]`;
	return message;
}

/** Whether an error says the turn was stopped on purpose. */
export function isAbortError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return error.name === 'AbortError' || /aborted|interrupted/i.test(error.message);
}

/**
 * Swallow expected abort errors; re-throw everything else unchanged.
 *
 * Errors reaching here are already readable — the stream turns Open Code's
 * structured errors into Error messages before throwing them.
 */
export function handleStreamError(error: unknown): void {
	if (isAbortError(error)) return;
	throw error;
}

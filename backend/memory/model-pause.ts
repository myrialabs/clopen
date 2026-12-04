/**
 * Standing the memory model down while its provider refuses requests.
 *
 * Memory work — extraction after every turn, judging, consolidation — calls the
 * model the user picked under Settings → Models → Memory, which is very often
 * the same free-tier model they chat with. Each queue entry used to back off on
 * its own, so with the provider saying "rate limited" or "usage limit reached"
 * every pending session still took its turn at hitting it, three at a time.
 * Measured on one install: about six thousand background sessions against a
 * free model, and the chat on that same model failing with "Free usage limit
 * reached" for most of the day.
 *
 * A limit is a property of the provider account, not of the entry that ran
 * into it, so the pause is global: the first limit error stops every memory
 * call until the pause runs out, and each further limit right after a pause
 * doubles it. Any success clears it.
 */

import { debug } from '$shared/utils/logger';
import { isUsageLimitError } from '$shared/utils/engine-status';

const FIRST_PAUSE_MS = 10 * 60_000;
const MAX_PAUSE_MS = 60 * 60_000;

let pausedUntil = 0;
let strikes = 0;

/** A rate limit or an exhausted quota — something only time (or another account) fixes. */
export function isProviderLimitError(message: string | null | undefined): boolean {
	const text = message ?? '';
	return isUsageLimitError(text) || /rate.?limit|too many requests|\b429\b/i.test(text);
}

/** Milliseconds until memory calls may resume; 0 when not paused. */
export function memoryModelPauseRemaining(): number {
	return Math.max(0, pausedUntil - Date.now());
}

/**
 * Record a failed memory-model call. Starts (or lengthens) the pause when the
 * failure is a provider limit; returns whether it did.
 *
 * Failures that land while a pause is already running are the in-flight calls
 * of the same burst, so they do not count as a new strike.
 */
export function noteMemoryModelFailure(message: string | null | undefined): boolean {
	if (!isProviderLimitError(message)) return false;
	if (memoryModelPauseRemaining() > 0) return true;
	strikes += 1;
	const pause = Math.min(FIRST_PAUSE_MS * 2 ** (strikes - 1), MAX_PAUSE_MS);
	pausedUntil = Date.now() + pause;
	debug.warn('memory', `Memory model hit a provider limit; pausing memory work for ${Math.round(pause / 60_000)} min: ${message}`);
	return true;
}

/** A call went through — the provider is answering again. */
export function noteMemoryModelSuccess(): void {
	strikes = 0;
	pausedUntil = 0;
}

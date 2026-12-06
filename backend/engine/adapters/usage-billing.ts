/**
 * Building blocks every adapter uses to report what a turn spent
 * (`TurnBilling` on the result event).
 *
 * Engines disagree on what "input tokens" means. Anthropic counts only the
 * uncached part; OpenAI-style APIs count the whole prompt, cached tokens
 * included. `UsageEntry.inputTokens` is always the UNCACHED part, so each
 * adapter says which convention its engine follows and `callUsage` subtracts
 * the cache where the engine included it.
 */

import type { UsageEntry } from '$shared/types/usage';

export function emptyEntry(model: string): UsageEntry {
	return {
		model,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		requests: 0,
		costUsd: null,
	};
}

export interface CallUsage {
	input?: number | null;
	output?: number | null;
	cacheRead?: number | null;
	cacheWrite?: number | null;
	reasoning?: number | null;
	costUsd?: number | null;
	/** Model API calls behind these numbers (default 1). */
	requests?: number;
	/** True when `input` already contains `cacheRead` + `cacheWrite` (OpenAI convention). */
	inputIncludesCache?: boolean;
}

/** One call's usage as an entry, with input normalized to the uncached part. */
export function callUsage(model: string, usage: CallUsage): UsageEntry {
	const cacheRead = Math.max(0, usage.cacheRead ?? 0);
	const cacheWrite = Math.max(0, usage.cacheWrite ?? 0);
	const rawInput = Math.max(0, usage.input ?? 0);
	return {
		model,
		inputTokens: usage.inputIncludesCache ? Math.max(0, rawInput - cacheRead - cacheWrite) : rawInput,
		outputTokens: Math.max(0, usage.output ?? 0),
		cacheReadTokens: cacheRead,
		cacheWriteTokens: cacheWrite,
		reasoningTokens: Math.max(0, usage.reasoning ?? 0),
		requests: usage.requests ?? 1,
		costUsd: typeof usage.costUsd === 'number' ? usage.costUsd : null,
	};
}

/** Add `part` into `target` (same model). Cost stays null only if both are null. */
export function addInto(target: UsageEntry, part: UsageEntry): void {
	target.inputTokens += part.inputTokens;
	target.outputTokens += part.outputTokens;
	target.cacheReadTokens += part.cacheReadTokens;
	target.cacheWriteTokens += part.cacheWriteTokens;
	target.reasoningTokens += part.reasoningTokens;
	target.requests += part.requests;
	if (part.costUsd !== null) target.costUsd = (target.costUsd ?? 0) + part.costUsd;
}

/**
 * Per-turn tally of model calls, one entry per model.
 *
 * Some engines repeat a call's usage on every message the call produced
 * (Claude splits one response into a message per content block, each carrying
 * the usage known so far — the output count grows as blocks stream). Passing
 * the call id counts the call once, at its latest numbers.
 */
export class TurnTally {
	private readonly calls = new Map<string, UsageEntry>();
	private readonly anonymous: UsageEntry[] = [];

	add(entry: UsageEntry, callId?: string | null): void {
		if (callId) this.calls.set(callId, { ...entry });
		else this.anonymous.push({ ...entry });
	}

	entries(): UsageEntry[] {
		const byModel = new Map<string, UsageEntry>();
		for (const entry of [...this.calls.values(), ...this.anonymous]) {
			const current = byModel.get(entry.model);
			if (current) addInto(current, entry);
			else byModel.set(entry.model, { ...entry });
		}
		return [...byModel.values()];
	}

	get isEmpty(): boolean {
		return this.calls.size === 0 && this.anonymous.length === 0;
	}

	reset(): void {
		this.calls.clear();
		this.anonymous.length = 0;
	}
}

/**
 * Running totals for engines that report spend cumulatively.
 *
 * Claude (`modelUsage`, `total_cost_usd`), Codex (`turn.completed.usage`) and
 * Qwen (`result.usage`) report what the whole engine session has used so far,
 * and keep counting across resume and fork — the first result of a resumed
 * session already carries every earlier turn. Recording that as the turn's
 * spend would charge each turn for all the turns before it.
 *
 * So the totals of every session are kept, keyed by the engine's own session
 * id, and a turn's spend is its totals minus the totals of the session it
 * resumed from. Persisted, because a chat resumed after a restart still
 * carries its old totals.
 */

import { getDatabase } from '$backend/database';
import type { EngineType } from '$shared/types/unified';
import type { UsageEntry } from '$shared/types/usage';

const NUMERIC_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'requests'] as const;

export function readSessionTotals(engine: EngineType, sessionKey: string): UsageEntry[] | null {
	const row = getDatabase()
		.prepare(`SELECT totals FROM usage_session_totals WHERE engine = ? AND session_key = ?`)
		.get(engine, sessionKey) as { totals: string } | null;
	if (!row) return null;
	try {
		return JSON.parse(row.totals) as UsageEntry[];
	} catch {
		return null;
	}
}

export function writeSessionTotals(engine: EngineType, sessionKey: string, totals: UsageEntry[]): void {
	getDatabase()
		.prepare(`INSERT OR REPLACE INTO usage_session_totals (engine, session_key, totals, updated_at) VALUES (?, ?, ?, ?)`)
		.run(engine, sessionKey, JSON.stringify(totals), new Date().toISOString());
}

/**
 * Totals minus the baseline, per model.
 *
 * A model whose counts went DOWN was reset under us (a `/clear`, a compaction
 * that restarted the counter, a fork that kept less than its source); its
 * current totals are then all new spend. Models with nothing new are dropped.
 */
export function subtractTotals(current: UsageEntry[], baseline: UsageEntry[]): UsageEntry[] {
	const base = new Map(baseline.map(e => [e.model, e]));
	const out: UsageEntry[] = [];
	for (const entry of current) {
		const prev = base.get(entry.model);
		if (!prev) {
			out.push({ ...entry });
			continue;
		}
		const reset = NUMERIC_FIELDS.some(f => entry[f] < prev[f])
			|| (entry.costUsd !== null && prev.costUsd !== null && entry.costUsd < prev.costUsd - 1e-9);
		if (reset) {
			out.push({ ...entry });
			continue;
		}
		const delta: UsageEntry = {
			model: entry.model,
			inputTokens: entry.inputTokens - prev.inputTokens,
			outputTokens: entry.outputTokens - prev.outputTokens,
			cacheReadTokens: entry.cacheReadTokens - prev.cacheReadTokens,
			cacheWriteTokens: entry.cacheWriteTokens - prev.cacheWriteTokens,
			reasoningTokens: entry.reasoningTokens - prev.reasoningTokens,
			requests: entry.requests - prev.requests,
			costUsd: entry.costUsd === null ? null : Math.max(0, entry.costUsd - (prev.costUsd ?? 0)),
		};
		if (hasSpend(delta)) out.push(delta);
	}
	return out;
}

export function hasSpend(entry: UsageEntry): boolean {
	return entry.inputTokens > 0 || entry.outputTokens > 0 || entry.cacheReadTokens > 0
		|| entry.cacheWriteTokens > 0 || (entry.costUsd ?? 0) > 0;
}

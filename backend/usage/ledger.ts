/**
 * Usage ledger — what every turn spent, and the sums the UI asks for.
 *
 * One row per model per turn. The USD on a row is settled once, when it is
 * written (`settleCost`), so a later price change never rewrites history and
 * a report always adds up to the rows it is made of.
 */

import { getDatabase } from '$backend/database';
import type { EngineType } from '$shared/types/unified';
import type {
	UsageBillingKind,
	UsageEntry,
	UsageFilter,
	UsageGroupBy,
	UsageGroupRow,
	UsageRecord,
	UsageSummary,
	UsageTotals
} from '$shared/types/usage';
import { settleCost } from './pricing';
import { hasSpend } from './session-totals';

export interface RecordContext {
	engine: EngineType;
	provider: string;
	accountId: number | null;
	accountName: string | null;
	projectId: string | null;
	chatSessionId: string | null;
	billingKind: UsageBillingKind;
	origin: 'live' | 'backfill';
	createdAt?: string;
}

export interface RecordedTurn {
	costUsd: number;
	inputTokens: number;
	outputTokens: number;
	rows: number;
}

/** Write a turn's entries. Entries that spent nothing are skipped. */
export function recordEntries(ctx: RecordContext, entries: UsageEntry[]): RecordedTurn {
	const db = getDatabase();
	const insert = db.prepare(`
		INSERT INTO usage_records (
			created_at, engine, provider, model, account_id, account_name, project_id, chat_session_id,
			input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, requests,
			cost_usd, cost_source, billing_kind, origin
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	const createdAt = ctx.createdAt ?? new Date().toISOString();
	const recorded: RecordedTurn = { costUsd: 0, inputTokens: 0, outputTokens: 0, rows: 0 };

	for (const entry of entries) {
		if (!hasSpend(entry)) continue;
		const { costUsd, costSource } = settleCost(entry, ctx.provider, ctx.billingKind);
		insert.run(
			createdAt, ctx.engine, ctx.provider, entry.model, ctx.accountId, ctx.accountName, ctx.projectId, ctx.chatSessionId,
			Math.max(0, Math.round(entry.inputTokens)), Math.max(0, Math.round(entry.outputTokens)),
			Math.max(0, Math.round(entry.cacheReadTokens)), Math.max(0, Math.round(entry.cacheWriteTokens)),
			Math.max(0, Math.round(entry.reasoningTokens)), Math.max(0, Math.round(entry.requests)),
			costUsd, costSource, ctx.billingKind, ctx.origin
		);
		recorded.rows++;
		recorded.costUsd += costUsd ?? 0;
		recorded.inputTokens += entry.inputTokens;
		recorded.outputTokens += entry.outputTokens;
	}
	return recorded;
}

// ============================================================================
// Queries
// ============================================================================

const TOTALS_SELECT = `
	COALESCE(SUM(input_tokens), 0)       AS inputTokens,
	COALESCE(SUM(output_tokens), 0)      AS outputTokens,
	COALESCE(SUM(cache_read_tokens), 0)  AS cacheReadTokens,
	COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens,
	COALESCE(SUM(reasoning_tokens), 0)   AS reasoningTokens,
	COALESCE(SUM(requests), 0)           AS requests,
	COUNT(*)                             AS turns,
	COALESCE(SUM(cost_usd), 0)           AS costUsd,
	COALESCE(SUM(CASE WHEN cost_source = 'estimated' THEN cost_usd ELSE 0 END), 0) AS estimatedCostUsd,
	COALESCE(SUM(CASE WHEN billing_kind = 'subscription' THEN cost_usd ELSE 0 END), 0) AS subscriptionCostUsd,
	COALESCE(SUM(CASE WHEN cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS unpricedTurns
`;

function whereOf(filter: UsageFilter): { sql: string; params: Array<string | number> } {
	const clauses = ['created_at >= ?', 'created_at < ?'];
	const params: Array<string | number> = [filter.from, filter.to];
	if (filter.engine) { clauses.push('engine = ?'); params.push(filter.engine); }
	if (filter.provider) { clauses.push('provider = ?'); params.push(filter.provider); }
	if (filter.accountId != null) { clauses.push('account_id = ?'); params.push(filter.accountId); }
	if (filter.projectId) { clauses.push('project_id = ?'); params.push(filter.projectId); }
	if (filter.chatSessionId) { clauses.push('chat_session_id = ?'); params.push(filter.chatSessionId); }
	return { sql: clauses.join(' AND '), params };
}

/** SQLite modifier that shifts UTC into the viewer's zone, e.g. "+420 minutes". */
function tzModifier(offsetMinutes: number): string {
	const clamped = Math.max(-14 * 60, Math.min(14 * 60, Math.round(offsetMinutes)));
	return `${clamped >= 0 ? '+' : ''}${clamped} minutes`;
}

function emptyTotals(): UsageTotals {
	return {
		inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
		requests: 0, turns: 0, costUsd: 0, estimatedCostUsd: 0, subscriptionCostUsd: 0, unpricedTurns: 0
	};
}

export function getTotals(filter: UsageFilter): UsageTotals {
	const { sql, params } = whereOf(filter);
	const row = getDatabase().prepare(`SELECT ${TOTALS_SELECT} FROM usage_records WHERE ${sql}`).get(...params) as UsageTotals | null;
	return row ?? emptyTotals();
}

export function getSummary(filter: UsageFilter, tzOffsetMinutes: number): Omit<UsageSummary, 'backfill'> {
	const { sql, params } = whereOf(filter);
	const modifier = tzModifier(tzOffsetMinutes);
	const daily = getDatabase().prepare(`
		SELECT date(created_at, ?) AS day,
			COALESCE(SUM(cost_usd), 0) AS costUsd,
			COALESCE(SUM(input_tokens), 0) AS inputTokens,
			COALESCE(SUM(output_tokens), 0) AS outputTokens,
			COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
			COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens
		FROM usage_records WHERE ${sql}
		GROUP BY day ORDER BY day
	`).all(modifier, ...params) as UsageSummary['daily'];
	return { totals: getTotals(filter), daily };
}

const GROUP_COLUMNS: Record<UsageGroupBy, string> = {
	engine: 'engine',
	provider: 'provider',
	model: 'model',
	account: "COALESCE(CAST(account_id AS TEXT), '')",
	project: "COALESCE(project_id, '')",
	session: "COALESCE(chat_session_id, '')",
	day: 'date(created_at, ?)',
};

export function getBreakdown(filter: UsageFilter, groupBy: UsageGroupBy, tzOffsetMinutes: number, limit = 200): UsageGroupRow[] {
	const { sql, params } = whereOf(filter);
	const column = GROUP_COLUMNS[groupBy];
	const groupParams = groupBy === 'day' ? [tzModifier(tzOffsetMinutes)] : [];
	const order = groupBy === 'day' ? 'key DESC' : 'costUsd DESC, turns DESC';
	const extra = groupBy === 'account'
		? ', MAX(account_name) AS accountName, MAX(engine) AS anyEngine'
		: groupBy === 'model'
			? ', MAX(provider) AS anyProvider'
			: groupBy === 'session'
				? ', MAX(project_id) AS anyProject'
				: '';
	const rows = getDatabase().prepare(`
		SELECT ${column} AS key, ${TOTALS_SELECT} ${extra}
		FROM usage_records WHERE ${sql}
		GROUP BY key ORDER BY ${order} LIMIT ?
	`).all(...groupParams, ...params, limit) as Array<UsageGroupRow & { accountName?: string; anyEngine?: string; anyProvider?: string; anyProject?: string }>;

	return labelRows(groupBy, rows);
}

function labelRows(groupBy: UsageGroupBy, rows: Array<UsageGroupRow & { accountName?: string; anyEngine?: string; anyProvider?: string; anyProject?: string }>): UsageGroupRow[] {
	const db = getDatabase();
	const projectName = (id: string | null | undefined): string | null => {
		if (!id) return null;
		return (db.prepare(`SELECT name FROM projects WHERE id = ?`).get(id) as { name: string } | null)?.name ?? null;
	};

	return rows.map(({ accountName, anyEngine, anyProvider, anyProject, ...row }) => {
		switch (groupBy) {
			case 'account':
				return { ...row, label: accountName || (row.key ? `Account ${row.key}` : 'Default account'), detail: anyEngine ?? null };
			case 'project':
				return { ...row, label: projectName(row.key) ?? (row.key ? 'Deleted project' : 'No project') };
			case 'session': {
				const session = row.key
					? db.prepare(`SELECT title, head_title FROM chat_sessions WHERE id = ?`).get(row.key) as { title: string | null; head_title: string | null } | null
					: null;
				return { ...row, label: session?.head_title || session?.title || (row.key ? (session ? 'Untitled chat' : 'Deleted chat') : 'No chat'), detail: projectName(anyProject) };
			}
			case 'model':
				return { ...row, label: row.key || 'Unknown model', detail: anyProvider ?? null };
			default:
				return { ...row, label: row.key || 'Unknown' };
		}
	});
}

/** What a chat has spent so far, across every engine and account it used. */
export function getSessionTotals(chatSessionId: string): UsageTotals {
	const row = getDatabase()
		.prepare(`SELECT ${TOTALS_SELECT} FROM usage_records WHERE chat_session_id = ?`)
		.get(chatSessionId) as UsageTotals | null;
	return row ?? emptyTotals();
}

/** USD spent in [from, to) for a budget's scope. */
export function getScopedSpend(scope: { engine?: string; provider?: string; accountId?: number }, from: string, to: string): number {
	const clauses = ['created_at >= ?', 'created_at < ?'];
	const params: Array<string | number> = [from, to];
	if (scope.engine) { clauses.push('engine = ?'); params.push(scope.engine); }
	if (scope.provider) { clauses.push('provider = ?'); params.push(scope.provider); }
	if (scope.accountId != null) { clauses.push('account_id = ?'); params.push(scope.accountId); }
	const row = getDatabase()
		.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM usage_records WHERE ${clauses.join(' AND ')}`)
		.get(...params) as { spent: number } | null;
	return row?.spent ?? 0;
}

interface RecordRow {
	id: number;
	created_at: string;
	engine: EngineType;
	provider: string;
	model: string;
	account_id: number | null;
	account_name: string | null;
	project_id: string | null;
	chat_session_id: string | null;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	reasoning_tokens: number;
	requests: number;
	cost_usd: number | null;
	cost_source: UsageRecord['costSource'];
	billing_kind: UsageRecord['billingKind'];
	origin: UsageRecord['origin'];
}

/** The newest records matching a filter, for the dashboard's activity list and CSV export. */
export function getRecords(filter: UsageFilter, limit: number, offset = 0): UsageRecord[] {
	const { sql, params } = whereOf(filter);
	const rows = getDatabase()
		.prepare(`SELECT * FROM usage_records WHERE ${sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
		.all(...params, Math.max(1, Math.min(5000, limit)), Math.max(0, offset)) as RecordRow[];
	return rows.map(row => ({
		id: row.id,
		createdAt: row.created_at,
		engine: row.engine,
		provider: row.provider,
		model: row.model,
		accountId: row.account_id,
		accountName: row.account_name,
		projectId: row.project_id,
		chatSessionId: row.chat_session_id,
		inputTokens: row.input_tokens,
		outputTokens: row.output_tokens,
		cacheReadTokens: row.cache_read_tokens,
		cacheWriteTokens: row.cache_write_tokens,
		reasoningTokens: row.reasoning_tokens,
		requests: row.requests,
		costUsd: row.cost_usd,
		costSource: row.cost_source,
		billingKind: row.billing_kind,
		origin: row.origin,
	}));
}

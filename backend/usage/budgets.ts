/**
 * Spend budgets — an optional limit the owner sets, per period.
 *
 * Providers without a quota API (an Anthropic or OpenAI key, Groq, NVIDIA…)
 * have no "remaining" of their own; a budget gives them one. A budget can
 * also cap a whole engine, a provider, or everything.
 *
 * Periods follow the server's local clock: a daily budget resets at local
 * midnight, a weekly one on Monday, a monthly one on the 1st. Each budget
 * alerts once per period at 80% and once at 100%.
 */

import { getDatabase } from '$backend/database';
import { engineQueries } from '$backend/database/queries/engine-queries';
import { getOwner } from '$backend/auth/auth-service';
import { sendPushToUser } from '$backend/push/sender';
import { ws } from '$backend/utils/ws';
import type { EngineType } from '$shared/types/unified';
import type { UsageBudget, UsageBudgetPeriod, UsageBudgetScope, UsageBudgetStatus } from '$shared/types/usage';
import { ENGINES } from '$shared/constants/engines';
import { debug } from '$shared/utils/logger';
import { getScopedSpend } from './ledger';
import { providerLabel } from './accounts';

interface BudgetRow {
	id: number;
	scope: UsageBudgetScope;
	scope_value: string | null;
	period: UsageBudgetPeriod;
	limit_usd: number;
	alert_level: number;
	alert_period: string | null;
	created_at: string;
}

const ALERT_LEVELS = [80, 100] as const;

function toBudget(row: BudgetRow): UsageBudget {
	return {
		id: row.id,
		scope: row.scope,
		scopeValue: row.scope_value,
		period: row.period,
		limitUsd: row.limit_usd,
		createdAt: row.created_at,
	};
}

/** Start and end of the period containing `now`, in the server's local time. */
export function periodBounds(period: UsageBudgetPeriod, now = new Date()): { start: Date; end: Date } {
	const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	if (period === 'daily') {
		return { start, end: new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1) };
	}
	if (period === 'weekly') {
		const sinceMonday = (start.getDay() + 6) % 7;
		const monday = new Date(start.getFullYear(), start.getMonth(), start.getDate() - sinceMonday);
		return { start: monday, end: new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7) };
	}
	const first = new Date(now.getFullYear(), now.getMonth(), 1);
	return { start: first, end: new Date(now.getFullYear(), now.getMonth() + 1, 1) };
}

function scopeFilter(budget: UsageBudget): { engine?: string; provider?: string; accountId?: number } {
	switch (budget.scope) {
		case 'engine': return { engine: budget.scopeValue ?? undefined };
		case 'provider': return { provider: budget.scopeValue ?? undefined };
		case 'account': return { accountId: budget.scopeValue ? Number(budget.scopeValue) : undefined };
		default: return {};
	}
}

export function budgetLabel(budget: UsageBudget): string {
	const period = budget.period === 'daily' ? 'Daily' : budget.period === 'weekly' ? 'Weekly' : 'Monthly';
	switch (budget.scope) {
		case 'engine': {
			const engine = ENGINES.find(e => e.type === budget.scopeValue);
			return `${period} · ${engine?.name ?? budget.scopeValue}`;
		}
		case 'provider':
			return `${period} · ${providerLabel(budget.scopeValue ?? '')}`;
		case 'account': {
			const account = budget.scopeValue ? engineQueries.getAccount(Number(budget.scopeValue)) : null;
			return `${period} · ${account?.name ?? 'Deleted account'}`;
		}
		default:
			return `${period} · All engines`;
	}
}

export function getBudgetStatus(budget: UsageBudget, now = new Date()): UsageBudgetStatus {
	const { start, end } = periodBounds(budget.period, now);
	const spentUsd = getScopedSpend(scopeFilter(budget), start.toISOString(), end.toISOString());
	return {
		...budget,
		label: budgetLabel(budget),
		spentUsd,
		usedPercent: budget.limitUsd > 0 ? Math.min(999, (spentUsd / budget.limitUsd) * 100) : 0,
		periodStart: start.toISOString(),
		resetsAt: end.toISOString(),
	};
}

export const budgetStore = {
	list(): UsageBudget[] {
		return (getDatabase().prepare(`SELECT * FROM usage_budgets ORDER BY created_at`).all() as BudgetRow[]).map(toBudget);
	},

	statuses(): UsageBudgetStatus[] {
		return budgetStore.list().map(b => getBudgetStatus(b));
	},

	create(input: { scope: UsageBudgetScope; scopeValue: string | null; period: UsageBudgetPeriod; limitUsd: number }): UsageBudget {
		const createdAt = new Date().toISOString();
		const result = getDatabase().prepare(`
			INSERT INTO usage_budgets (scope, scope_value, period, limit_usd, created_at) VALUES (?, ?, ?, ?, ?)
		`).run(input.scope, input.scope === 'global' ? null : input.scopeValue, input.period, input.limitUsd, createdAt) as { lastInsertRowid: number | bigint };
		return { id: Number(result.lastInsertRowid), scope: input.scope, scopeValue: input.scope === 'global' ? null : input.scopeValue, period: input.period, limitUsd: input.limitUsd, createdAt };
	},

	update(id: number, input: { period: UsageBudgetPeriod; limitUsd: number }): void {
		// A new limit or period starts its alerts over.
		getDatabase().prepare(`UPDATE usage_budgets SET period = ?, limit_usd = ?, alert_level = 0, alert_period = NULL WHERE id = ?`)
			.run(input.period, input.limitUsd, id);
	},

	delete(id: number): void {
		getDatabase().prepare(`DELETE FROM usage_budgets WHERE id = ?`).run(id);
	},

	/** Budgets that apply to one account: its own, its engine's, its provider's and the global ones. */
	forAccount(engine: EngineType, accountId: number, provider: string): UsageBudgetStatus[] {
		return budgetStore.list()
			.filter(b => b.scope === 'global'
				|| (b.scope === 'engine' && b.scopeValue === engine)
				|| (b.scope === 'provider' && b.scopeValue === provider)
				|| (b.scope === 'account' && b.scopeValue === String(accountId)))
			.map(b => getBudgetStatus(b));
	},
};

/**
 * After a turn is recorded: alert on any budget that just crossed 80% or 100%
 * in its current period. The level reached is remembered per period, so each
 * alert fires once.
 */
export async function checkBudgetAlerts(): Promise<void> {
	const db = getDatabase();
	const rows = db.prepare(`SELECT * FROM usage_budgets`).all() as BudgetRow[];
	for (const row of rows) {
		const status = getBudgetStatus(toBudget(row));
		const periodKey = status.periodStart;
		const already = row.alert_period === periodKey ? row.alert_level : 0;
		const reached = [...ALERT_LEVELS].reverse().find(level => status.usedPercent >= level) ?? 0;
		if (reached <= already) continue;

		db.prepare(`UPDATE usage_budgets SET alert_level = ?, alert_period = ? WHERE id = ?`).run(reached, periodKey, row.id);
		const title = reached >= 100 ? 'Budget reached' : 'Budget almost reached';
		const body = `${status.label}: $${status.spentUsd.toFixed(2)} of $${status.limitUsd.toFixed(2)} (${Math.round(status.usedPercent)}%)`;
		ws.emit.global('usage:budget-alert', { budgetId: row.id, level: reached, title, message: body });
		const owner = getOwner();
		if (owner) {
			await sendPushToUser(owner.id, { title, body, tag: `usage-budget-${row.id}` })
				.catch(error => debug.warn('usage', 'Could not push budget alert:', error));
		}
	}
}

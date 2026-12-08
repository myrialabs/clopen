/**
 * Quota math shared by every place that tells the user how much is left: the
 * chat-header chip, Settings → Usage, and chat apps (Telegram /status). One
 * reading, so a chip and a chat message never disagree about the same account.
 */

import type { EngineType } from '$shared/types/unified';
import type { AccountQuota, QuotaWindow, UsageBudgetStatus } from '$shared/types/usage';

/** The account a chat on `engine` runs on: the chosen one, or the active one. */
export function pickAccountQuota(quotas: AccountQuota[], engine: EngineType, accountId: number | null, provider: string): AccountQuota | null {
	const candidates = quotas.filter(q => q.engine === engine);
	if (accountId) return candidates.find(q => q.accountId === accountId) ?? null;
	return candidates.find(q => q.isActive && q.provider === provider)
		?? candidates.find(q => q.isActive)
		?? candidates[0]
		?? null;
}

/** Used percent of a window, or null when only absolute numbers are known. */
export function windowUsedPercent(window: QuotaWindow): number | null {
	if (window.unlimited) return 0;
	if (window.usedPercent !== null) return window.usedPercent;
	if (window.used !== null && window.limit) return Math.min(100, (window.used / window.limit) * 100);
	return null;
}

/** The window closest to running out: what the chip shows first. */
export function tightestWindow(windows: QuotaWindow[]): QuotaWindow | null {
	let best: QuotaWindow | null = null;
	let bestUsed = -1;
	for (const window of windows) {
		const used = windowUsedPercent(window);
		if (used === null || window.unlimited) continue;
		if (used > bestUsed) {
			best = window;
			bestUsed = used;
		}
	}
	return best;
}

/** A budget shown as a window next to the provider's. */
export function budgetWindow(budget: UsageBudgetStatus): QuotaWindow {
	return {
		id: `budget-${budget.id}`,
		label: `Budget: ${budget.label}`,
		windowSeconds: null,
		usedPercent: Math.min(100, budget.usedPercent),
		used: budget.spentUsd,
		limit: budget.limitUsd,
		unit: 'usd',
		resetsAt: budget.resetsAt,
		...(budget.usedPercent >= 100 ? { exhausted: true } : {}),
	};
}

/** Provider windows plus budgets, as one list for the at-a-glance pick. */
export function accountWindows(quota: AccountQuota): QuotaWindow[] {
	return [...(quota.snapshot?.windows ?? []), ...quota.budgets.map(budgetWindow)];
}

/** "in 2h 5m" until `iso`, "now" once it has passed, null when unknown. */
export function formatResetIn(iso: string | null, now = Date.now()): string | null {
	if (!iso) return null;
	const ms = Date.parse(iso) - now;
	if (Number.isNaN(ms)) return null;
	if (ms <= 0) return 'now';
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return `in ${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `in ${hours}h ${minutes % 60}m`;
	const days = Math.floor(hours / 24);
	return `in ${days}d ${hours % 24}h`;
}

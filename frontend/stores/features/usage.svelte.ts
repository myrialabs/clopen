/**
 * Usage & quota store.
 *
 * Holds every engine account's provider quota (refreshed by the server after
 * each turn and pushed as `usage:quota-updated`) and the spend of chats the
 * UI is showing. The quota chip in the chat header and Settings → Usage both
 * read from here.
 *
 * Reads are cheap to ask for: the server answers from its cache and only
 * goes to a provider when a snapshot is stale, so polling while something
 * is on screen does not hammer anyone.
 */

import ws, { onWsReconnect } from '$frontend/utils/ws';
import { addNotification } from '$frontend/stores/ui/notification.svelte';
import { openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
import type { IconName } from '$shared/types/ui/icons';
import { debug } from '$shared/utils/logger';
import type { EngineType } from '$shared/types/unified';
import type { AccountQuota, QuotaWindow, UsageBudgetScope, UsageTotals } from '$shared/types/usage';

/** While anything shows quota, re-ask this often (the server serves from cache). */
const POLL_MS = 5 * 60 * 1000;

interface UsageState {
	quotas: AccountQuota[];
	loaded: boolean;
	loading: boolean;
	/** `engine:accountId` keys being refreshed by hand. */
	refreshing: Record<string, boolean>;
	/** Spend per chat session, for the chats the UI asked about. */
	sessionTotals: Record<string, UsageTotals>;
	/** Bumped when a turn is recorded, so open dashboards know to reload. */
	revision: number;
}

export const usageState = $state<UsageState>({
	quotas: [],
	loaded: false,
	loading: false,
	refreshing: {},
	sessionTotals: {},
	revision: 0,
});

export type UsageTab = 'overview' | 'limits' | 'budgets' | 'activity';

/** Which Settings → Usage tab is open, and a budget to start filling in. */
export const usageUi = $state<{ tab: UsageTab; budgetDraft: { scope: UsageBudgetScope; value: string } | null }>({
	tab: 'overview',
	budgetDraft: null,
});

/** Open Settings → Usage on a tab, optionally with a budget form pre-filled. */
export function openUsageSettings(tab: UsageTab = 'overview', budgetDraft: { scope: UsageBudgetScope; value: string } | null = null): void {
	usageUi.tab = tab;
	usageUi.budgetDraft = budgetDraft;
	openSettingsModal('usage');
}

let initialized = false;
let watchers = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;

function keyOf(engine: string, accountId: number): string {
	return `${engine}:${accountId}`;
}

function upsertQuota(quota: AccountQuota): void {
	const index = usageState.quotas.findIndex(q => q.engine === quota.engine && q.accountId === quota.accountId);
	if (index === -1) usageState.quotas = [...usageState.quotas, quota];
	else usageState.quotas[index] = quota;
}

export async function loadQuotas(opts: { wait?: boolean } = {}): Promise<void> {
	if (usageState.loading) return;
	usageState.loading = true;
	try {
		usageState.quotas = await ws.http('usage:quotas', { wait: opts.wait });
		usageState.loaded = true;
	} catch (error) {
		debug.warn('usage', 'Could not load quotas:', error);
	} finally {
		usageState.loading = false;
	}
}

/** Read one account from its provider now. */
export async function refreshQuota(engine: EngineType, accountId: number): Promise<void> {
	const key = keyOf(engine, accountId);
	usageState.refreshing[key] = true;
	try {
		const quota = await ws.http('usage:quota-refresh', { engine, accountId });
		if (quota) upsertQuota(quota);
	} catch (error) {
		debug.warn('usage', 'Quota refresh failed:', error);
	} finally {
		usageState.refreshing[key] = false;
	}
}

export async function loadSessionTotals(chatSessionId: string): Promise<void> {
	try {
		usageState.sessionTotals[chatSessionId] = await ws.http('usage:session-totals', { chatSessionId });
	} catch (error) {
		debug.warn('usage', 'Could not load session spend:', error);
	}
}

/**
 * Keep quotas fresh while a component shows them. Returns the stop function;
 * polling runs only while at least one watcher is mounted.
 */
export function watchQuotas(): () => void {
	watchers++;
	if (!usageState.loaded) void loadQuotas();
	if (!pollTimer) pollTimer = setInterval(() => void loadQuotas(), POLL_MS);
	return () => {
		watchers = Math.max(0, watchers - 1);
		if (watchers === 0 && pollTimer) {
			clearInterval(pollTimer);
			pollTimer = null;
		}
	};
}

/** Subscribe to server pushes, once per app. */
export function initUsage(): void {
	if (initialized) return;
	initialized = true;

	ws.on('usage:quota-updated', ({ quota }) => upsertQuota(quota));

	// Accounts added, removed, switched or signed in again: the list itself changed.
	ws.on('usage:accounts-changed', () => {
		if (usageState.loaded) void loadQuotas();
	});

	ws.on('usage:recorded', ({ chatSessionId }) => {
		usageState.revision++;
		if (chatSessionId && usageState.sessionTotals[chatSessionId]) void loadSessionTotals(chatSessionId);
	});

	ws.on('usage:budget-alert', ({ level, title, message }) => {
		addNotification({ type: level >= 100 ? 'error' : 'warning', title, message, duration: 10000 });
	});

	onWsReconnect(() => {
		if (watchers > 0) void loadQuotas();
	});
}

// ============================================================================
// Shared helpers for the chip and the dashboard
// ============================================================================

/** The account a chat on `engine` runs on: the chosen one, or the active one. */
export function quotaForSelection(engine: EngineType, accountId: number | null, provider: string): AccountQuota | null {
	const candidates = usageState.quotas.filter(q => q.engine === engine);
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

export function usageTone(usedPercent: number | null): 'ok' | 'warn' | 'high' | 'full' | 'none' {
	if (usedPercent === null) return 'none';
	if (usedPercent >= 100) return 'full';
	if (usedPercent >= 90) return 'high';
	if (usedPercent >= 75) return 'warn';
	return 'ok';
}

export function formatUsd(amount: number | null | undefined, opts: { precise?: boolean } = {}): string {
	if (amount === null || amount === undefined || Number.isNaN(amount)) return '-';
	if (amount === 0) return '$0';
	const abs = Math.abs(amount);
	if (abs < 0.01) return `${amount < 0 ? '-' : ''}<$0.01`;
	const digits = opts.precise || abs < 100 ? 2 : 0;
	return `${amount < 0 ? '-' : ''}$${abs.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** "in 2h 14m", "in 3d", "now": the time left until an ISO time. */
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

export function formatWindowAmount(window: QuotaWindow): string {
	if (window.unlimited) return 'Unlimited';
	if (window.used !== null && window.limit !== null) {
		if (window.unit === 'usd') return `${formatUsd(window.used)} / ${formatUsd(window.limit)}`;
		const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 1 });
		return `${fmt(window.used)} / ${fmt(window.limit)}${window.unit === 'requests' ? ' req' : window.unit === 'tokens' ? ' tok' : ''}`;
	}
	const used = windowUsedPercent(window);
	return used === null ? '-' : `${Math.round(used)}% used`;
}

/** A battery that drains as the limit is used, so "what is left" reads at a glance. */
export function batteryIcon(usedPercent: number | null, needsAttention = false): IconName {
	if (needsAttention) return 'lucide:battery-warning';
	if (usedPercent === null) return 'lucide:battery-medium';
	if (usedPercent >= 75) return 'lucide:battery-low';
	if (usedPercent >= 35) return 'lucide:battery-medium';
	return 'lucide:battery-full';
}

/** One account's quota, if loaded. */
export function quotaOf(engine: EngineType, accountId: number): AccountQuota | null {
	return usageState.quotas.find(q => q.engine === engine && q.accountId === accountId) ?? null;
}

export type QuotaHealth = 'attention' | 'low' | 'ok' | 'none' | 'loading';

/**
 * How an account stands, for sorting and filtering long lists:
 * attention = the provider rejected the credential, the read failed, a limit
 * is reached or there is no credit; low = the tightest window is 75%+ used;
 * none = the provider has no limits API (and no budget applies).
 */
export function quotaHealth(quota: AccountQuota): QuotaHealth {
	const snapshot = quota.snapshot;
	if (!snapshot) return 'loading';
	if (snapshot.status === 'needs_reauth' || snapshot.status === 'error' || snapshot.warning) return 'attention';
	const windows: QuotaWindow[] = [
		...snapshot.windows,
		...quota.budgets.map(b => ({ id: `budget-${b.id}`, label: b.label, windowSeconds: null, usedPercent: b.usedPercent, used: b.spentUsd, limit: b.limitUsd, unit: 'usd' as const, resetsAt: b.resetsAt })),
	];
	if (windows.some(w => w.exhausted || (windowUsedPercent(w) ?? 0) >= 100)) return 'attention';
	const tightest = tightestWindow(windows);
	const used = tightest ? windowUsedPercent(tightest) : null;
	if (used !== null && used >= 75) return 'low';
	if (snapshot.status === 'unsupported' && quota.budgets.length === 0) return 'none';
	return 'ok';
}

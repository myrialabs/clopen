<!--
  Settings → Usage

  Spend across every engine, provider, model, account, project and chat;
  what every account's provider says is left; budgets; and the raw activity
  with CSV export. Amounts are USD. Subscription use (Claude, ChatGPT,
  Copilot, Grok Build sign-ins) is shown at API list prices and marked as such:
  it is what the tokens are worth, not what was charged.
-->

<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import AccountQuotaRow from '$frontend/components/usage/AccountQuotaRow.svelte';
	import DailySpendChart from '$frontend/components/usage/DailySpendChart.svelte';
	import ws from '$frontend/utils/ws';
	import { formatTokens } from '$frontend/utils/format';
	import { isDarkMode } from '$frontend/utils/theme';
	import { ENGINES } from '$shared/constants/engines';
	import { debug } from '$shared/utils/logger';
	import { formatUsd, loadQuotas, quotaHealth, usageState, usageUi, watchQuotas, type QuotaHealth, type UsageTab } from '$frontend/stores/features/usage.svelte';
	import type { EngineType } from '$shared/types/unified';
	import type { IconName } from '$shared/types/ui/icons';
	import type {
		AccountQuota,
		UsageBudgetPeriod,
		UsageBudgetScope,
		UsageBudgetStatus,
		UsageGroupBy,
		UsageGroupRow,
		UsageRecord,
		UsageSummary
	} from '$shared/types/usage';

	type Range = 'today' | '7d' | '30d' | 'month' | '90d';

	const TABS: Array<{ id: UsageTab; label: string; icon: IconName }> = [
		{ id: 'overview', label: 'Spend', icon: 'lucide:chart-column' },
		{ id: 'limits', label: 'Limits', icon: 'lucide:battery-medium' },
		{ id: 'budgets', label: 'Budgets', icon: 'lucide:wallet' },
		{ id: 'activity', label: 'Activity', icon: 'lucide:receipt' },
	];
	const RANGES: Array<{ id: Range; label: string }> = [
		{ id: 'today', label: 'Today' },
		{ id: '7d', label: 'Last 7 days' },
		{ id: '30d', label: 'Last 30 days' },
		{ id: 'month', label: 'This month' },
		{ id: '90d', label: 'Last 90 days' },
	];
	const GROUPS: Array<{ id: UsageGroupBy; label: string }> = [
		{ id: 'engine', label: 'Engine' },
		{ id: 'provider', label: 'Provider' },
		{ id: 'model', label: 'Model' },
		{ id: 'account', label: 'Account' },
		{ id: 'project', label: 'Project' },
		{ id: 'session', label: 'Chat' },
		{ id: 'day', label: 'Day' },
	];

	let range = $state<Range>('30d');
	/** Long breakdowns show their top rows until asked for the rest. */
	const BREAKDOWN_PREVIEW = 8;
	let showAllRows = $state(false);
	const RECORDS_PAGE = 100;
	let recordsHasMore = $state(false);
	let engineFilter = $state<EngineType | ''>('');
	let groupBy = $state<UsageGroupBy>('model');

	let summary = $state<UsageSummary | null>(null);
	let breakdown = $state<UsageGroupRow[]>([]);
	let records = $state<UsageRecord[]>([]);
	let budgets = $state<UsageBudgetStatus[]>([]);
	let loading = $state(false);
	let exporting = $state(false);
	let backfill = $state<UsageSummary['backfill'] | null>(null);
	let now = $state(Date.now());

	// ── Range ──
	function localDay(date: Date): string {
		return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
	}

	const bounds = $derived.by(() => {
		const today = new Date();
		const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
		const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
		let from = start;
		if (range === '7d') from = new Date(start.getFullYear(), start.getMonth(), start.getDate() - 6);
		else if (range === '30d') from = new Date(start.getFullYear(), start.getMonth(), start.getDate() - 29);
		else if (range === '90d') from = new Date(start.getFullYear(), start.getMonth(), start.getDate() - 89);
		else if (range === 'month') from = new Date(start.getFullYear(), start.getMonth(), 1);
		const days: string[] = [];
		for (let d = new Date(from); d < end; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) days.push(localDay(d));
		return { from: from.toISOString(), to: end.toISOString(), days };
	});

	const filter = $derived({
		from: bounds.from,
		to: bounds.to,
		engine: engineFilter || null,
		tzOffsetMinutes: -new Date().getTimezoneOffset(),
	});

	// ── Loading ──
	async function loadSpend(): Promise<void> {
		loading = true;
		try {
			const [s, b] = await Promise.all([
				ws.http('usage:summary', filter),
				ws.http('usage:breakdown', { ...filter, groupBy }),
			]);
			summary = s;
			backfill = s.backfill;
			breakdown = b;
		} catch (error) {
			debug.warn('usage', 'Could not load spend:', error);
		} finally {
			loading = false;
		}
	}

	async function loadRecords(more = false): Promise<void> {
		try {
			const page = await ws.http('usage:records', { ...filter, limit: RECORDS_PAGE, offset: more ? records.length : 0 });
			records = more ? [...records, ...page] : page;
			recordsHasMore = page.length === RECORDS_PAGE;
		} catch (error) {
			debug.warn('usage', 'Could not load activity:', error);
		}
	}

	async function loadBudgets(): Promise<void> {
		try {
			budgets = await ws.http('usage:budgets-list', {});
		} catch (error) {
			debug.warn('usage', 'Could not load budgets:', error);
		}
	}

	$effect(() => {
		// Re-read when the range, filter, grouping or tab changes, or a turn was recorded.
		void filter;
		void groupBy;
		void usageState.revision;
		if (usageUi.tab === 'overview') void loadSpend();
		else if (usageUi.tab === 'activity') void loadRecords();
		else if (usageUi.tab === 'budgets') void loadBudgets();
	});

	let stopWatching: (() => void) | null = null;
	let ticker: ReturnType<typeof setInterval> | null = null;
	const offProgress = ws.on('usage:backfill-progress', (progress) => {
		backfill = progress;
		if (progress.state === 'done' && usageUi.tab === 'overview') void loadSpend();
	});
	onMount(() => {
		stopWatching = watchQuotas();
		ticker = setInterval(() => { now = Date.now(); }, 30_000);
	});
	onDestroy(() => {
		stopWatching?.();
		if (ticker) clearInterval(ticker);
		offProgress();
	});

	// ── Limits: compact rows grouped by engine, so many accounts stay short ──
	const engineOrder = new Map(ENGINES.map((e, i) => [e.type, i]));
	type HealthFilter = 'all' | 'attention' | 'low' | 'ok' | 'none';
	const HEALTH_FILTERS: Array<{ id: HealthFilter; label: string }> = [
		{ id: 'all', label: 'All' },
		{ id: 'attention', label: 'Needs attention' },
		{ id: 'low', label: 'Running low' },
		{ id: 'ok', label: 'OK' },
		{ id: 'none', label: 'No limits API' },
	];
	const HEALTH_RANK: Record<QuotaHealth, number> = { attention: 0, low: 1, ok: 2, loading: 3, none: 4 };
	let healthFilter = $state<HealthFilter>('all');
	let limitsSearch = $state('');
	let expandedRows = $state<Record<string, boolean>>({});
	let collapsedEngines = $state<Record<string, boolean>>({});

	/** One entry per remote identity: the account shown, and the others signed into it. */
	const identityGroups = $derived.by(() => {
		const groups = new Map<string, AccountQuota[]>();
		for (const q of usageState.quotas) {
			if (engineFilter && q.engine !== engineFilter) continue;
			const list = groups.get(q.identityKey) ?? [];
			list.push(q);
			groups.set(q.identityKey, list);
		}
		return [...groups.values()].map(list => {
			const sorted = [...list].sort((a, b) => Number(b.isActive) - Number(a.isActive) || (engineOrder.get(a.engine) ?? 0) - (engineOrder.get(b.engine) ?? 0));
			return { main: sorted[0]!, others: sorted.slice(1), health: quotaHealth(sorted[0]!) };
		});
	});

	const healthCounts = $derived.by(() => {
		const counts: Record<HealthFilter, number> = { all: identityGroups.length, attention: 0, low: 0, ok: 0, none: 0 };
		for (const g of identityGroups) if (g.health !== 'loading') counts[g.health]++;
		return counts;
	});

	const visibleGroups = $derived.by(() => {
		const query = limitsSearch.trim().toLowerCase();
		return identityGroups.filter(g => {
			if (healthFilter !== 'all' && g.health !== healthFilter) return false;
			if (!query) return true;
			return [g.main.accountName, g.main.providerLabel, g.main.snapshot?.accountLabel, engineName(g.main.engine), ...g.others.map(o => o.accountName)]
				.some(text => text?.toLowerCase().includes(query));
		});
	});

	/** Sections per engine, worst first inside each. */
	const engineSections = $derived.by(() => {
		const sections = new Map<string, typeof visibleGroups>();
		for (const g of visibleGroups) {
			const list = sections.get(g.main.engine) ?? [];
			list.push(g);
			sections.set(g.main.engine, list);
		}
		return [...sections.entries()]
			.sort(([a], [b]) => (engineOrder.get(a as EngineType) ?? 0) - (engineOrder.get(b as EngineType) ?? 0))
			.map(([engine, groups]) => ({
				engine,
				groups: [...groups].sort((a, b) => HEALTH_RANK[a.health] - HEALTH_RANK[b.health] || Number(b.main.isActive) - Number(a.main.isActive) || a.main.accountName.localeCompare(b.main.accountName)),
				attention: groups.filter(g => g.health === 'attention').length,
				low: groups.filter(g => g.health === 'low').length,
			}));
	});

	/** A long list starts with only the engines that need a look open. */
	function isEngineCollapsed(engine: string, attention: number, low: number): boolean {
		if (engine in collapsedEngines) return collapsedEngines[engine]!;
		if (limitsSearch.trim() || healthFilter !== 'all') return false;
		return visibleGroups.length > 12 && attention === 0 && low === 0;
	}

	function toggleEngine(engine: string, attention: number, low: number): void {
		collapsedEngines[engine] = !isEngineCollapsed(engine, attention, low);
	}

	function setAllEngines(collapsed: boolean): void {
		const next: Record<string, boolean> = {};
		for (const section of engineSections) next[section.engine] = collapsed;
		collapsedEngines = next;
	}

	function rowKey(quota: AccountQuota): string {
		return `${quota.engine}:${quota.accountId}`;
	}

	// ── Budgets ──
	let budgetScope = $state<UsageBudgetScope>('global');
	let budgetValue = $state('');
	let budgetPeriod = $state<UsageBudgetPeriod>('monthly');
	let budgetLimit = $state('');
	let budgetError = $state('');
	let budgetLimitInput = $state<HTMLInputElement | null>(null);
	let editingBudgetId = $state<number | null>(null);
	let editPeriod = $state<UsageBudgetPeriod>('monthly');
	let editLimit = $state('');

	// A "Set a budget" link elsewhere arrives with the form pre-filled.
	$effect(() => {
		const draft = usageUi.budgetDraft;
		if (!draft) return;
		budgetScope = draft.scope;
		budgetValue = draft.value;
		usageUi.budgetDraft = null;
		setTimeout(() => budgetLimitInput?.focus(), 50);
	});

	const providerOptions = $derived.by(() => {
		const seen = new Map<string, string>();
		for (const q of usageState.quotas) if (!seen.has(q.provider)) seen.set(q.provider, q.providerLabel);
		return [...seen].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label));
	});
	const accountOptions = $derived(
		[...usageState.quotas]
			.sort((a, b) => (engineOrder.get(a.engine) ?? 0) - (engineOrder.get(b.engine) ?? 0) || a.accountName.localeCompare(b.accountName))
			.map(q => ({ id: String(q.accountId), label: `${engineName(q.engine)}: ${q.accountName} (${q.providerLabel})` }))
	);

	async function createBudget(): Promise<void> {
		budgetError = '';
		const limitUsd = Number(budgetLimit);
		if (!Number.isFinite(limitUsd) || limitUsd <= 0) {
			budgetError = 'Enter a limit above $0.';
			return;
		}
		if (budgetScope !== 'global' && !budgetValue) {
			budgetError = 'Choose what the budget covers.';
			return;
		}
		try {
			await ws.http('usage:budget-create', { scope: budgetScope, scopeValue: budgetScope === 'global' ? null : budgetValue, period: budgetPeriod, limitUsd });
			budgetLimit = '';
			await Promise.all([loadBudgets(), loadQuotas()]);
		} catch (error) {
			budgetError = error instanceof Error ? error.message : 'Could not save the budget.';
		}
	}

	function startEditBudget(budget: UsageBudgetStatus): void {
		editingBudgetId = budget.id;
		editPeriod = budget.period;
		editLimit = String(budget.limitUsd);
	}

	async function saveBudget(): Promise<void> {
		const limitUsd = Number(editLimit);
		if (editingBudgetId === null || !Number.isFinite(limitUsd) || limitUsd <= 0) return;
		await ws.http('usage:budget-update', { id: editingBudgetId, period: editPeriod, limitUsd });
		editingBudgetId = null;
		await Promise.all([loadBudgets(), loadQuotas()]);
	}

	async function deleteBudget(id: number): Promise<void> {
		await ws.http('usage:budget-delete', { id });
		await Promise.all([loadBudgets(), loadQuotas()]);
	}

	// ── Export ──
	function csvCell(value: unknown): string {
		const text = value === null || value === undefined ? '' : String(value);
		return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
	}

	async function exportCsv(): Promise<void> {
		exporting = true;
		try {
			const rows = await ws.http('usage:records', { ...filter, limit: 5000 });
			const header = ['time', 'engine', 'provider', 'model', 'account', 'project_id', 'chat_id', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'requests', 'cost_usd', 'cost_source', 'billing', 'origin'];
			const lines = rows.map(r => [
				r.createdAt, r.engine, r.provider, r.model, r.accountName, r.projectId, r.chatSessionId,
				r.inputTokens, r.outputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.reasoningTokens, r.requests,
				r.costUsd, r.costSource, r.billingKind, r.origin,
			].map(csvCell).join(','));
			const blob = new Blob([[header.join(','), ...lines].join('\n')], { type: 'text/csv' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = `clopen-usage-${bounds.days[0]}-to-${bounds.days[bounds.days.length - 1]}.csv`;
			a.click();
			URL.revokeObjectURL(url);
		} finally {
			exporting = false;
		}
	}

	// ── Display helpers ──
	const totals = $derived(summary?.totals ?? null);
	const maxRowCost = $derived(Math.max(0, ...breakdown.map(r => r.costUsd)));

	function engineName(engine: string | null | undefined): string {
		return ENGINES.find(e => e.type === engine)?.name ?? engine ?? '';
	}

	function engineIcon(engine: string): string | null {
		const info = ENGINES.find(e => e.type === engine);
		return info ? (isDarkMode() ? info.icon.dark : info.icon.light) : null;
	}

	function rowLabel(row: UsageGroupRow): string {
		return groupBy === 'engine' ? engineName(row.key) : row.label;
	}

	function rowDetail(row: UsageGroupRow): string | null {
		if (groupBy === 'account') return engineName(row.detail);
		return row.detail ?? null;
	}

	function recordTime(iso: string): string {
		return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	}

	function costNote(record: UsageRecord): string | null {
		const parts: string[] = [];
		if (record.costSource === 'estimated') parts.push('Estimated');
		if (record.costSource === 'unknown') parts.push('No price');
		if (record.billingKind === 'subscription') parts.push('Subscription');
		return parts.length ? parts.join(', ') : null;
	}

	const cardClass = 'rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50';
	const selectClass = 'px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-violet-500/40';
	const buttonClass = 'flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors disabled:opacity-50';
</script>

<div class="@container space-y-4">
	<!-- Tabs -->
	<div class="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800/80 w-fit max-w-full overflow-x-auto">
		{#each TABS as t (t.id)}
			<button
				type="button"
				class="flex items-center gap-1.5 px-3.5 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap {usageUi.tab === t.id ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm' : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'}"
				onclick={() => (usageUi.tab = t.id)}
			>
				<Icon name={t.icon} class="w-4 h-4" />
				{t.label}
			</button>
		{/each}
	</div>

	<!-- Filters: one row, above everything they affect -->
	{#if usageUi.tab !== 'budgets'}
		<div class="flex flex-wrap items-center gap-2">
			{#if usageUi.tab !== 'limits'}
				<select class={selectClass} bind:value={range} aria-label="Time range">
					{#each RANGES as r (r.id)}<option value={r.id}>{r.label}</option>{/each}
				</select>
			{/if}
			<select class={selectClass} bind:value={engineFilter} aria-label="Engine">
				<option value="">All engines</option>
				{#each ENGINES as e (e.type)}<option value={e.type}>{e.name}</option>{/each}
			</select>
			{#if usageUi.tab === 'activity'}
				<button type="button" class="ml-auto {buttonClass}" onclick={exportCsv} disabled={exporting}>
					<Icon name={exporting ? 'lucide:loader' : 'lucide:download'} class="w-4 h-4 {exporting ? 'animate-spin' : ''}" />
					Export CSV
				</button>
			{/if}
			{#if usageUi.tab === 'limits'}
				<button type="button" class="ml-auto {buttonClass}" onclick={() => loadQuotas({ wait: true })} disabled={usageState.loading}>
					<Icon name="lucide:refresh-cw" class="w-4 h-4 {usageState.loading ? 'animate-spin' : ''}" />
					Refresh all
				</button>
			{/if}
		</div>
	{/if}

	{#if backfill && backfill.state !== 'done' && (usageUi.tab === 'overview' || usageUi.tab === 'activity')}
		<div class="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-violet-50 dark:bg-violet-900/15 border border-violet-200 dark:border-violet-800/40 text-sm text-violet-800 dark:text-violet-200">
			<Icon name="lucide:loader" class="w-4 h-4 animate-spin shrink-0" />
			<span>Adding up chats from before usage was tracked ({backfill.processedSessions.toLocaleString()} of {backfill.totalSessions.toLocaleString()}). Older spend is estimated from list prices.</span>
		</div>
	{/if}

	{#if usageUi.tab === 'overview'}
		<!-- Headline numbers -->
		<div class="grid grid-cols-2 @2xl:grid-cols-4 gap-3">
			<div class="p-4 {cardClass}">
				<div class="text-xs font-medium text-slate-500 dark:text-slate-400">Spend</div>
				<div class="mt-1 text-lg font-semibold text-slate-900 dark:text-slate-100 tabular-nums">{totals ? formatUsd(totals.costUsd) : '-'}</div>
				{#if totals && totals.subscriptionCostUsd > 0}
					<div class="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-snug">{formatUsd(totals.subscriptionCostUsd)} of it on subscriptions, at API prices</div>
				{/if}
			</div>
			<div class="p-4 {cardClass}">
				<div class="text-xs font-medium text-slate-500 dark:text-slate-400">Input and output</div>
				<div class="mt-1 text-lg font-semibold text-slate-900 dark:text-slate-100 tabular-nums">{totals ? formatTokens(totals.inputTokens + totals.outputTokens) : '-'}</div>
				{#if totals}
					<div class="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">{formatTokens(totals.inputTokens)} in, {formatTokens(totals.outputTokens)} out</div>
				{/if}
			</div>
			<div class="p-4 {cardClass}">
				<div class="text-xs font-medium text-slate-500 dark:text-slate-400">Cache</div>
				<div class="mt-1 text-lg font-semibold text-slate-900 dark:text-slate-100 tabular-nums">{totals ? formatTokens(totals.cacheReadTokens + totals.cacheWriteTokens) : '-'}</div>
				{#if totals}
					<div class="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">{formatTokens(totals.cacheReadTokens)} read, {formatTokens(totals.cacheWriteTokens)} written</div>
				{/if}
			</div>
			<div class="p-4 {cardClass}">
				<div class="text-xs font-medium text-slate-500 dark:text-slate-400">Turns</div>
				<div class="mt-1 text-lg font-semibold text-slate-900 dark:text-slate-100 tabular-nums">{totals ? totals.turns.toLocaleString() : '-'}</div>
				{#if totals && totals.unpricedTurns > 0}
					<div class="mt-1 text-xs text-slate-500 dark:text-slate-400">{totals.unpricedTurns.toLocaleString()} on models without a known price</div>
				{/if}
			</div>
		</div>

		<!-- Daily spend -->
		<div class="p-4 {cardClass} space-y-3">
			<div class="flex items-center justify-between">
				<h4 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Spend per day</h4>
				{#if loading}<Icon name="lucide:loader" class="w-4 h-4 animate-spin text-slate-400" />{/if}
			</div>
			{#if summary}
				<DailySpendChart daily={summary.daily} days={bounds.days} />
			{/if}
		</div>

		<!-- Breakdown -->
		<div class="{cardClass} overflow-hidden">
			<div class="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 dark:border-slate-700/50">
				<h4 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Breakdown</h4>
				<select class={selectClass} bind:value={groupBy} aria-label="Group by">
					{#each GROUPS as g (g.id)}<option value={g.id}>By {g.label.toLowerCase()}</option>{/each}
				</select>
			</div>
			{#if breakdown.length === 0}
				<p class="px-4 py-8 text-center text-sm text-slate-500">No usage in this range.</p>
			{:else}
				<div class="divide-y divide-slate-100 dark:divide-slate-700/50">
					{#each showAllRows ? breakdown : breakdown.slice(0, BREAKDOWN_PREVIEW) as row (row.key)}
						<div class="px-4 py-3 space-y-2">
							<div class="flex items-center justify-between gap-3">
								<div class="flex items-center gap-2.5 min-w-0">
									{#if groupBy === 'engine' && engineIcon(row.key)}
										<span class="flex shrink-0 [&>svg]:w-5 [&>svg]:h-5">{@html engineIcon(row.key)}</span>
									{/if}
									<div class="min-w-0">
										<div class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{rowLabel(row)}</div>
										{#if rowDetail(row)}<div class="text-xs text-slate-500 dark:text-slate-400 truncate">{rowDetail(row)}</div>{/if}
									</div>
								</div>
								<div class="text-right shrink-0">
									<div class="text-sm font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">{formatUsd(row.costUsd)}</div>
									<div class="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
										{formatTokens(row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens)} in, {formatTokens(row.outputTokens)} out, {row.turns.toLocaleString()} turns
									</div>
								</div>
							</div>
							<div class="h-1.5 rounded-full bg-slate-100 dark:bg-slate-700/60 overflow-hidden">
								<div class="h-full bg-violet-500 rounded-full" style="width: {maxRowCost > 0 ? (row.costUsd / maxRowCost) * 100 : 0}%"></div>
							</div>
						</div>
					{/each}
				</div>
				{#if breakdown.length > BREAKDOWN_PREVIEW}
					<button type="button" class="w-full px-4 py-2 text-xs font-medium text-violet-600 dark:text-violet-400 border-t border-slate-200 dark:border-slate-700/50 hover:bg-slate-50 dark:hover:bg-slate-800/60" onclick={() => (showAllRows = !showAllRows)}>
						{showAllRows ? 'Show fewer' : `Show all ${breakdown.length}`}
					</button>
				{/if}
			{/if}
		</div>

		<p class="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
			Costs the engine reports are used as is (Claude Code, OpenCode, Pi, Cline); the rest are estimated from models.dev list prices.
			Subscription accounts are priced as if billed by the API to show what the usage is worth. They are not charged per token.
		</p>
	{:else if usageUi.tab === 'limits'}
		{#if !usageState.loaded}
			<div class="flex items-center justify-center py-10"><Icon name="lucide:loader" class="w-5 h-5 animate-spin text-slate-400" /></div>
		{:else if identityGroups.length === 0}
			<p class="py-8 text-center text-sm text-slate-500">No engine accounts yet.</p>
		{:else}
			<!-- Find an account and narrow by how it stands -->
			<div class="flex flex-wrap items-center gap-2">
				<div class="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 focus-within:ring-2 focus-within:ring-violet-500/40 w-full @md:w-60">
					<Icon name="lucide:search" class="w-3.5 h-3.5 text-slate-400 shrink-0" />
					<input type="text" placeholder="Search accounts" bind:value={limitsSearch} class="w-full bg-transparent text-xs text-slate-800 dark:text-slate-200 placeholder:text-slate-400 focus:outline-none" />
				</div>
				<div class="flex flex-wrap items-center gap-1">
					{#each HEALTH_FILTERS as f (f.id)}
						{#if f.id === 'all' || healthCounts[f.id] > 0}
							<button
								type="button"
								class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition-colors {healthFilter === f.id ? 'border-violet-500 bg-violet-50 dark:bg-violet-900/25 text-violet-700 dark:text-violet-300' : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-slate-600'}"
								onclick={() => (healthFilter = f.id)}
							>
								{#if f.id === 'attention'}<span class="w-1.5 h-1.5 rounded-full bg-amber-500"></span>{/if}
								{#if f.id === 'low'}<span class="w-1.5 h-1.5 rounded-full bg-red-500"></span>{/if}
								{f.label}
								<span class="tabular-nums text-slate-400">{healthCounts[f.id]}</span>
							</button>
						{/if}
					{/each}
				</div>
				{#if engineSections.length > 1}
					<div class="ml-auto flex items-center gap-1 text-xs">
						<button type="button" class="px-2 py-1 rounded-md text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700/60" onclick={() => setAllEngines(false)}>Expand all</button>
						<button type="button" class="px-2 py-1 rounded-md text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700/60" onclick={() => setAllEngines(true)}>Collapse all</button>
					</div>
				{/if}
			</div>

			{#if engineSections.length === 0}
				<p class="py-8 text-center text-sm text-slate-500">No accounts match.</p>
			{:else}
				<div class="space-y-2.5">
					{#each engineSections as section (section.engine)}
						{@const collapsed = isEngineCollapsed(section.engine, section.attention, section.low)}
						<div class="{cardClass} overflow-hidden">
							<button
								type="button"
								class="flex items-center gap-2.5 w-full px-4 py-2.5 text-left hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors"
								aria-expanded={!collapsed}
								onclick={() => toggleEngine(section.engine, section.attention, section.low)}
							>
								<Icon name="lucide:chevron-down" class="w-4 h-4 text-slate-400 transition-transform {collapsed ? '-rotate-90' : ''}" />
								{#if engineIcon(section.engine)}
									<span class="flex shrink-0 [&>svg]:w-4 [&>svg]:h-4">{@html engineIcon(section.engine)}</span>
								{/if}
								<span class="text-sm font-semibold text-slate-900 dark:text-slate-100">{engineName(section.engine)}</span>
								<span class="text-xs text-slate-500 dark:text-slate-400">{section.groups.length} {section.groups.length === 1 ? 'account' : 'accounts'}</span>
								<span class="ml-auto flex items-center gap-1.5">
									{#if section.attention > 0}
										<span class="px-2 py-0.5 rounded-full text-2xs font-semibold bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300">{section.attention} need attention</span>
									{/if}
									{#if section.low > 0}
										<span class="px-2 py-0.5 rounded-full text-2xs font-semibold bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300">{section.low} running low</span>
									{/if}
								</span>
							</button>
							{#if !collapsed}
								<div class="border-t border-slate-200 dark:border-slate-700/50 divide-y divide-slate-100 dark:divide-slate-700/50">
									{#each section.groups as group (group.main.identityKey)}
										<AccountQuotaRow
											quota={group.main}
											sharedWith={group.others}
											{now}
											expanded={!!expandedRows[rowKey(group.main)]}
											onToggle={() => (expandedRows[rowKey(group.main)] = !expandedRows[rowKey(group.main)])}
										/>
									{/each}
								</div>
							{/if}
						</div>
					{/each}
				</div>
			{/if}
		{/if}
	{:else if usageUi.tab === 'budgets'}
		<div class="p-4 {cardClass} space-y-3">
			<div>
				<h4 class="text-sm font-semibold text-slate-900 dark:text-slate-100">New budget</h4>
				<p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Get an alert at 80% and 100%. For providers that don't report limits, a budget is what the Limits tab shows as remaining.</p>
			</div>
			<div class="flex flex-wrap items-center gap-2">
				<select class={selectClass} bind:value={budgetScope} onchange={() => (budgetValue = '')} aria-label="Applies to">
					<option value="global">All engines</option>
					<option value="engine">One engine</option>
					<option value="provider">One provider</option>
					<option value="account">One account</option>
				</select>
				{#if budgetScope === 'engine'}
					<select class={selectClass} bind:value={budgetValue} aria-label="Engine">
						<option value="">Choose engine...</option>
						{#each ENGINES as e (e.type)}<option value={e.type}>{e.name}</option>{/each}
					</select>
				{:else if budgetScope === 'provider'}
					<select class={selectClass} bind:value={budgetValue} aria-label="Provider">
						<option value="">Choose provider...</option>
						{#each providerOptions as p (p.id)}<option value={p.id}>{p.label}</option>{/each}
					</select>
				{:else if budgetScope === 'account'}
					<select class="{selectClass} max-w-72" bind:value={budgetValue} aria-label="Account">
						<option value="">Choose account...</option>
						{#each accountOptions as a (a.id)}<option value={a.id}>{a.label}</option>{/each}
					</select>
				{/if}
				<select class={selectClass} bind:value={budgetPeriod} aria-label="Period">
					<option value="daily">Daily</option>
					<option value="weekly">Weekly</option>
					<option value="monthly">Monthly</option>
				</select>
				<div class="flex items-center rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 focus-within:ring-2 focus-within:ring-violet-500/40">
					<span class="pl-2.5 text-xs text-slate-400">$</span>
					<input type="number" min="0" step="0.01" placeholder="Limit" bind:value={budgetLimit} bind:this={budgetLimitInput} onkeydown={(e) => e.key === 'Enter' && createBudget()} class="w-24 px-2 py-1.5 text-xs bg-transparent text-slate-800 dark:text-slate-200 focus:outline-none" />
				</div>
				<button type="button" class="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-violet-600 text-white hover:bg-violet-700 transition-colors" onclick={createBudget}>
					Add budget
				</button>
			</div>
			{#if budgetError}<p class="text-xs text-red-600 dark:text-red-400">{budgetError}</p>{/if}
		</div>

		{#if budgets.length === 0}
			<p class="py-6 text-center text-sm text-slate-500">No budgets yet.</p>
		{:else}
			<div class="space-y-2.5">
				{#each budgets as budget (budget.id)}
					<div class="p-4 {cardClass} space-y-2.5">
						<div class="flex items-center justify-between gap-2">
							<span class="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">{budget.label}</span>
							<div class="flex items-center gap-1 shrink-0">
								<button type="button" class="flex p-1.5 rounded-md text-slate-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors" onclick={() => startEditBudget(budget)} title="Edit budget">
									<Icon name="lucide:pencil" class="w-4 h-4" />
								</button>
								<button type="button" class="flex p-1.5 rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors" onclick={() => deleteBudget(budget.id)} title="Delete budget">
									<Icon name="lucide:trash-2" class="w-4 h-4" />
								</button>
							</div>
						</div>
						<div class="h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
							<div class="h-full rounded-full {budget.usedPercent >= 100 ? 'bg-red-500' : budget.usedPercent >= 80 ? 'bg-amber-500' : 'bg-emerald-500'}" style="width: {Math.min(100, budget.usedPercent)}%"></div>
						</div>
						<div class="flex justify-between text-xs text-slate-500 dark:text-slate-400 tabular-nums">
							<span>{formatUsd(budget.spentUsd, { precise: true })} of {formatUsd(budget.limitUsd, { precise: true })} ({Math.round(budget.usedPercent)}%)</span>
							<span>Resets {new Date(budget.resetsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
						</div>
						{#if editingBudgetId === budget.id}
							<div class="flex flex-wrap items-center gap-2 pt-1">
								<select class={selectClass} bind:value={editPeriod} aria-label="Period">
									<option value="daily">Daily</option>
									<option value="weekly">Weekly</option>
									<option value="monthly">Monthly</option>
								</select>
								<div class="flex items-center rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800">
									<span class="pl-2.5 text-xs text-slate-400">$</span>
									<input type="number" min="0" step="0.01" bind:value={editLimit} class="w-24 px-2 py-1.5 text-xs bg-transparent text-slate-800 dark:text-slate-200 focus:outline-none" />
								</div>
								<button type="button" class="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-violet-600 text-white hover:bg-violet-700" onclick={saveBudget}>Save</button>
								<button type="button" class="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400" onclick={() => (editingBudgetId = null)}>Cancel</button>
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/if}
	{:else if usageUi.tab === 'activity'}
		{#if records.length === 0}
			<p class="py-8 text-center text-sm text-slate-500">No usage in this range.</p>
		{:else}
			<div class="{cardClass} overflow-x-auto">
				<table class="w-full text-sm">
					<thead class="bg-slate-50 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400">
						<tr>
							<th class="text-left font-medium px-4 py-2.5">Time</th>
							<th class="text-left font-medium px-4 py-2.5">Engine and model</th>
							<th class="text-left font-medium px-4 py-2.5">Account</th>
							<th class="text-right font-medium px-4 py-2.5">In</th>
							<th class="text-right font-medium px-4 py-2.5">Out</th>
							<th class="text-right font-medium px-4 py-2.5">Cost</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-slate-100 dark:divide-slate-700/50">
						{#each records as r (r.id)}
							<tr class="text-slate-800 dark:text-slate-200 align-top">
								<td class="px-4 py-2.5 whitespace-nowrap tabular-nums text-slate-600 dark:text-slate-300">{recordTime(r.createdAt)}</td>
								<td class="px-4 py-2.5">
									<div class="truncate max-w-64">{engineName(r.engine)}: <span class="font-mono text-xs">{r.model}</span></div>
									<div class="text-xs text-slate-500 dark:text-slate-400">{r.provider}</div>
								</td>
								<td class="px-4 py-2.5 truncate max-w-36">{r.accountName ?? '-'}</td>
								<td class="px-4 py-2.5 text-right tabular-nums">{formatTokens(r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens)}</td>
								<td class="px-4 py-2.5 text-right tabular-nums">{formatTokens(r.outputTokens)}</td>
								<td class="px-4 py-2.5 text-right whitespace-nowrap">
									<div class="tabular-nums font-medium">{formatUsd(r.costUsd, { precise: true })}</div>
									{#if costNote(r)}<div class="text-xs text-slate-500 dark:text-slate-400">{costNote(r)}</div>{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			{#if recordsHasMore}
				<div class="flex justify-center">
					<button type="button" class={buttonClass} onclick={() => loadRecords(true)}>Load more</button>
				</div>
			{/if}
			<p class="text-xs text-slate-500 dark:text-slate-400">Estimated: priced from list prices. Subscription: shown at API prices, not charged. Export CSV includes up to 5,000 rows.</p>
		{/if}
	{/if}
</div>

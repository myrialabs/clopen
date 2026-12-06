<!--
  One engine account and what its provider says is left: every limit window,
  balances, recent use the provider reports, and the owner's budgets that
  apply to it. Used in the chat-header popover (`sm`), and in Settings → Usage
  inside an expandable account row (`showHeader={false}`).
-->

<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import QuotaWindowRow from './QuotaWindowRow.svelte';
	import UsageNotice from './UsageNotice.svelte';
	import { ENGINES } from '$shared/constants/engines';
	import { isDarkMode } from '$frontend/utils/theme';
	import { formatRelativeTime } from '$frontend/utils/format';
	import { openAccountFix } from '$frontend/stores/ui/settings-modal.svelte';
	import { formatResetIn, formatUsd, openUsageSettings, refreshQuota, usageState } from '$frontend/stores/features/usage.svelte';
	import type { AccountQuota, QuotaWindow } from '$shared/types/usage';

	interface Props {
		quota: AccountQuota;
		/** Other accounts signed into the same remote identity (shown once, named here). */
		sharedWith?: AccountQuota[];
		now?: number;
		size?: 'sm' | 'md';
		/** Show the engine icon and name (off where the engine is obvious). */
		showEngine?: boolean;
		/** Off when a row above already shows the account (Settings → Usage). */
		showHeader?: boolean;
	}

	const { quota, sharedWith = [], now = Date.now(), size = 'md', showEngine = true, showHeader = true }: Props = $props();

	const engineInfo = $derived(ENGINES.find(e => e.type === quota.engine));
	const snapshot = $derived(quota.snapshot);
	const refreshing = $derived(!!usageState.refreshing[`${quota.engine}:${quota.accountId}`]);

	const subtitle = $derived(
		[showEngine ? engineInfo?.name : null, quota.providerLabel, snapshot?.accountLabel]
			.filter((part): part is string => !!part)
			.join(' · ')
	);
	const sharedText = $derived(
		sharedWith.map(s => `${ENGINES.find(e => e.type === s.engine)?.name ?? s.engine} (${s.accountName})`).join(', ')
	);

	const budgetWindows = $derived<QuotaWindow[]>(quota.budgets.map(b => ({
		id: `budget-${b.id}`,
		label: `Budget: ${b.label}`,
		windowSeconds: null,
		usedPercent: Math.min(100, b.usedPercent),
		used: b.spentUsd,
		limit: b.limitUsd,
		unit: 'usd',
		resetsAt: b.resetsAt,
		...(b.usedPercent >= 100 ? { exhausted: true } : {}),
	})));

	const fixAction = $derived({
		label: quota.auth === 'api_key' ? 'Update key' : 'Sign in again',
		icon: quota.auth === 'api_key' ? 'lucide:key-round' as const : 'lucide:log-in' as const,
		onclick: () => openAccountFix(quota.engine, quota.accountId),
	});
	const budgetAction = $derived({
		label: 'Set a budget',
		icon: 'lucide:wallet' as const,
		onclick: () => openUsageSettings('budgets', { scope: 'account', value: String(quota.accountId) }),
	});

	const nameSize = $derived(size === 'sm' ? 'text-xs' : 'text-sm');
	const metaSize = $derived(size === 'sm' ? 'text-2xs' : 'text-xs');

	function balanceText(amount: number, currency: string): string {
		return currency === 'USD' ? formatUsd(amount, { precise: true }) : `${amount.toLocaleString()} ${currency}`;
	}
</script>

<div class="space-y-3">
	{#if showHeader}
		<div class="flex items-start justify-between gap-2">
			<div class="flex items-center gap-2 min-w-0">
				{#if showEngine && engineInfo}
					<span class="flex items-center justify-center shrink-0 [&>svg]:w-4 [&>svg]:h-4" title={engineInfo.name}>
						{@html isDarkMode() ? engineInfo.icon.dark : engineInfo.icon.light}
					</span>
				{/if}
				<div class="min-w-0">
					<div class="flex items-center gap-1.5 min-w-0">
						<span class="{nameSize} font-semibold text-slate-900 dark:text-slate-100 truncate">{quota.accountName}</span>
						{#if quota.isActive}
							<span class="px-1.5 py-px rounded-full text-3xs font-semibold bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300">Active</span>
						{/if}
						{#if snapshot?.plan}
							<span class="px-1.5 py-px rounded-full text-3xs font-semibold bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 truncate">{snapshot.plan}</span>
						{/if}
					</div>
					<div class="{metaSize} text-slate-500 dark:text-slate-400 truncate">{subtitle}</div>
				</div>
			</div>
			{#if snapshot?.status !== 'unsupported'}
				<button
					type="button"
					class="flex p-1 rounded-md text-slate-400 hover:text-violet-600 hover:bg-violet-50 dark:hover:bg-violet-900/20 transition-colors disabled:opacity-50"
					onclick={() => refreshQuota(quota.engine, quota.accountId)}
					disabled={refreshing}
					title={snapshot ? `Updated ${formatRelativeTime(snapshot.fetchedAt, now)}. Click to refresh.` : 'Refresh'}
				>
					<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5 {refreshing ? 'animate-spin' : ''}" />
				</button>
			{/if}
		</div>
	{/if}

	{#if sharedWith.length > 0}
		<p class="{metaSize} text-slate-500 dark:text-slate-400">Also used by {sharedText}</p>
	{/if}

	<!-- Status -->
	{#if !snapshot}
		<div class="flex items-center gap-2 {metaSize} text-slate-500">
			<Icon name="lucide:loader" class="w-3.5 h-3.5 animate-spin" />
			Reading limits...
		</div>
	{:else if snapshot.status === 'needs_reauth'}
		<UsageNotice tone="warn" {size} message={snapshot.message ?? 'Sign in again to read usage limits.'} action={fixAction} />
	{:else if snapshot.status === 'unsupported'}
		<UsageNotice tone="info" {size} message={snapshot.message ?? ''} action={budgetWindows.length === 0 ? budgetAction : null} />
	{:else if snapshot.status === 'error'}
		<UsageNotice
			tone="error"
			{size}
			message={snapshot.message ?? 'Could not read the limits.'}
			detail={snapshot.windows.length > 0 ? `Showing the numbers read ${formatRelativeTime(snapshot.fetchedAt, now)}.` : null}
		/>
	{:else if snapshot.warning}
		<UsageNotice tone="warn" {size} message={snapshot.warning} />
	{:else if snapshot.message && snapshot.windows.length === 0 && snapshot.balances.length === 0}
		<p class="{metaSize} text-slate-500 dark:text-slate-400">{snapshot.message}</p>
	{/if}

	<!-- Windows -->
	{#if snapshot && (snapshot.windows.length > 0 || budgetWindows.length > 0)}
		<div class="space-y-3">
			{#each snapshot.windows as window (window.id)}
				<QuotaWindowRow {window} {now} {size} />
			{/each}
			{#each budgetWindows as window (window.id)}
				<QuotaWindowRow {window} {now} {size} />
			{/each}
		</div>
	{/if}

	<!-- Balances and what the provider reports about recent use -->
	{#if snapshot && (snapshot.balances.length > 0 || (snapshot.stats?.length ?? 0) > 0)}
		<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
			{#each snapshot.balances as balance (balance.id)}
				<dt class="text-slate-500 dark:text-slate-400">{balance.label}</dt>
				<dd class="text-right tabular-nums text-slate-800 dark:text-slate-200">
					<span class="font-semibold">{balanceText(balance.amount, balance.currency)}</span>
					{#if balance.of !== null && balance.of !== undefined && balance.of > 0}
						<span class="text-slate-500 dark:text-slate-400">of {balanceText(balance.of, balance.currency)}</span>
					{/if}
					{#if balance.renewsAt}
						<span class="text-slate-500 dark:text-slate-400" title={new Date(balance.renewsAt).toLocaleString()}>, renews {formatResetIn(balance.renewsAt, now)}</span>
					{/if}
				</dd>
			{/each}
			{#each snapshot.stats ?? [] as stat (stat.label)}
				<dt class="text-slate-500 dark:text-slate-400">{stat.label}</dt>
				<dd class="text-right tabular-nums text-slate-800 dark:text-slate-200">{stat.value}</dd>
			{/each}
		</dl>
	{/if}
</div>

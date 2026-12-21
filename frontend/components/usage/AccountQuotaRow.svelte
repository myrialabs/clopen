<!--
  One account as a compact row (Settings → Usage → Limits): who it is, and the
  one thing worth knowing at a glance (the tightest limit, the balance, or
  what needs fixing). Expands to every window, balance and stat. Keeps a long
  list of accounts short.
-->

<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import AccountQuotaCard from './AccountQuotaCard.svelte';
	import { openAccountFix } from '$frontend/stores/ui/settings-modal.svelte';
	import {
		accountWindows,
		batteryIcon,
		formatResetIn,
		formatUsd,
		quotaHealth,
		refreshQuota,
		tightestWindow,
		usageState,
		windowUsedPercent
	} from '$frontend/stores/features/usage.svelte';
	import type { AccountQuota, QuotaBalance } from '$shared/types/usage';

	interface Props {
		quota: AccountQuota;
		sharedWith?: AccountQuota[];
		now?: number;
		expanded: boolean;
		onToggle: () => void;
	}

	const { quota, sharedWith = [], now = Date.now(), expanded, onToggle }: Props = $props();

	const snapshot = $derived(quota.snapshot);
	const health = $derived(quotaHealth(quota));
	const refreshing = $derived(!!usageState.refreshing[`${quota.engine}:${quota.accountId}`]);

	const windows = $derived(accountWindows(quota));
	const tightest = $derived(tightestWindow(windows));
	const used = $derived(tightest ? windowUsedPercent(tightest) : null);
	const firstBalance = $derived(snapshot?.balances[0] ?? null);

	const subtitle = $derived(
		[quota.providerLabel, snapshot?.accountLabel].filter((part): part is string => !!part).join(' · ')
	);
	const toneBar = $derived(
		used === null ? 'bg-slate-400' : used >= 90 ? 'bg-red-500' : used >= 75 ? 'bg-amber-500' : 'bg-emerald-500'
	);
	const toneText = $derived(
		used === null ? 'text-slate-500' : used >= 90 ? 'text-red-600 dark:text-red-400' : used >= 75 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-700 dark:text-slate-300'
	);

	function balanceText(balance: QuotaBalance): string {
		return balance.currency === 'USD' ? formatUsd(balance.amount, { precise: true }) : `${balance.amount.toLocaleString()} ${balance.currency}`;
	}

	function fix(e: MouseEvent) {
		e.stopPropagation();
		openAccountFix(quota.engine, quota.accountId);
	}

	function refresh(e: MouseEvent) {
		e.stopPropagation();
		void refreshQuota(quota.engine, quota.accountId);
	}
</script>

<div class="{expanded ? 'bg-slate-50/70 dark:bg-slate-800/40' : ''}">
	<div
		class="flex items-center gap-3 px-4 py-2.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors"
		role="button"
		tabindex="0"
		aria-expanded={expanded}
		onclick={onToggle}
		onkeydown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onToggle())}
	>
		<Icon name="lucide:chevron-right" class="w-3.5 h-3.5 shrink-0 text-slate-400 transition-transform {expanded ? 'rotate-90' : ''}" />

		<!-- Who -->
		<div class="min-w-0 flex-1">
			<div class="flex items-center gap-1.5 min-w-0">
				<span class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{quota.accountName}</span>
				{#if quota.isActive}
					<span class="px-1.5 py-px rounded-full text-3xs font-semibold bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300 shrink-0">Active</span>
				{/if}
				{#if snapshot?.plan}
					<span class="px-1.5 py-px rounded-full text-3xs font-semibold bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 shrink-0">{snapshot.plan}</span>
				{/if}
			</div>
			<div class="text-xs text-slate-500 dark:text-slate-400 truncate">{subtitle}</div>
		</div>

		<!-- The one thing to know -->
		<div class="shrink-0 flex items-center gap-2">
			{#if health === 'loading'}
				<Icon name="lucide:loader" class="w-3.5 h-3.5 animate-spin text-slate-400" />
			{:else if snapshot?.status === 'needs_reauth'}
				<button
					type="button"
					class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold shadow-sm bg-amber-500 hover:bg-amber-600 text-white dark:text-slate-900 dark:hover:bg-amber-400 transition-colors"
					onclick={fix}
					title={snapshot.message ?? undefined}
				>
					<Icon name={quota.auth === 'api_key' ? 'lucide:key-round' : 'lucide:log-in'} class="w-3.5 h-3.5" />
					{quota.auth === 'api_key' ? 'Update key' : 'Sign in again'}
				</button>
			{:else if snapshot?.status === 'error'}
				<span class="inline-flex items-center gap-1 text-xs font-medium text-red-600 dark:text-red-400" title={snapshot.message ?? undefined}>
					<Icon name="lucide:circle-alert" class="w-3.5 h-3.5" />
					Unavailable
				</span>
			{:else if snapshot?.warning}
				<span class="inline-flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400" title={snapshot.warning}>
					<Icon name="lucide:battery-warning" class="w-4 h-4" />
					No credit
				</span>
			{:else if tightest && used !== null}
				{#if firstBalance}
					<span class="hidden @lg:inline text-xs tabular-nums text-slate-500 dark:text-slate-400" title={firstBalance.label}>{balanceText(firstBalance)}</span>
				{/if}
				<div class="hidden @md:block w-24">
					<div class="h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
						<div class="h-full rounded-full {toneBar}" style="width: {Math.min(100, used)}%"></div>
					</div>
					<div class="mt-0.5 text-3xs text-slate-500 dark:text-slate-400 truncate" title={tightest.resetsAt ? `Resets ${formatResetIn(tightest.resetsAt, now)}` : undefined}>{tightest.label}</div>
				</div>
				<span class="inline-flex items-center gap-1 text-xs font-semibold tabular-nums {toneText}">
					<Icon name={batteryIcon(used)} class="w-4 h-4" />
					{Math.max(0, Math.round(100 - used))}% left
				</span>
			{:else if firstBalance}
				<span class="text-xs tabular-nums text-slate-700 dark:text-slate-300">
					<span class="text-slate-500 dark:text-slate-400">{firstBalance.label}</span>
					<span class="font-semibold ml-1">{balanceText(firstBalance)}</span>
				</span>
			{:else if snapshot?.status === 'unsupported'}
				<span class="text-xs text-slate-400 dark:text-slate-500">No limits API</span>
			{:else}
				<span class="text-xs text-slate-400 dark:text-slate-500">No limits reported</span>
			{/if}

			{#if snapshot && snapshot.status !== 'unsupported'}
				<button
					type="button"
					class="flex p-1 rounded-md text-slate-400 hover:text-violet-600 hover:bg-violet-50 dark:hover:bg-violet-900/20 transition-colors disabled:opacity-50"
					onclick={refresh}
					disabled={refreshing}
					title="Refresh"
				>
					<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5 {refreshing ? 'animate-spin' : ''}" />
				</button>
			{/if}
		</div>
	</div>

	{#if expanded}
		<div class="pl-10 pr-4 pb-3.5 pt-1">
			<AccountQuotaCard {quota} {sharedWith} {now} showHeader={false} />
		</div>
	{/if}
</div>

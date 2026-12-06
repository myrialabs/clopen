<!--
  Usage Limits Indicator (compact)

  Sits next to the context ring in the chat PanelHeader: a battery that
  drains with the account's tightest limit, plus what is left (icon only when
  the panel is narrow). The popover shows every window the provider reports
  (5-hour session, daily, weekly, monthly, balances, budgets) and what this
  chat has spent. Works for every engine and provider.
-->

<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import AccountQuotaCard from '$frontend/components/usage/AccountQuotaCard.svelte';
	import { chatModelState } from '$frontend/stores/ui/chat-model.svelte';
	import { sessionState } from '$frontend/stores/core/sessions.svelte';
	import { formatTokens } from '$frontend/utils/format';
	import {
		batteryIcon,
		formatUsd,
		loadSessionTotals,
		openUsageSettings,
		quotaForSelection,
		refreshQuota,
		tightestWindow,
		usageState,
		usageTone,
		watchQuotas,
		windowUsedPercent
	} from '$frontend/stores/features/usage.svelte';

	interface Props {
		isMobile?: boolean;
	}

	const { isMobile = false }: Props = $props();

	const quota = $derived(quotaForSelection(chatModelState.engine, chatModelState.accountId, chatModelState.provider));
	const snapshot = $derived(quota?.snapshot ?? null);
	const sharedWith = $derived(
		quota ? usageState.quotas.filter(q => q.identityKey === quota.identityKey && !(q.engine === quota.engine && q.accountId === quota.accountId)) : []
	);

	/** Provider windows plus budgets, as one list for the at-a-glance pick. */
	const allWindows = $derived([
		...(snapshot?.windows ?? []),
		...(quota?.budgets ?? []).map(b => ({
			id: `budget-${b.id}`, label: `Budget: ${b.label}`, windowSeconds: null, usedPercent: Math.min(100, b.usedPercent),
			used: b.spentUsd, limit: b.limitUsd, unit: 'usd' as const, resetsAt: b.resetsAt,
		})),
	]);
	const tightest = $derived(tightestWindow(allWindows));
	const used = $derived(tightest ? windowUsedPercent(tightest) : null);
	const needsAttention = $derived(snapshot?.status === 'needs_reauth' || !!snapshot?.warning);
	const tone = $derived(tightest?.exhausted ? 'full' : usageTone(used));
	const label = $derived(tightest && used !== null ? `${Math.max(0, Math.round(100 - used))}%` : null);

	const iconClass = $derived(
		needsAttention ? 'text-amber-500'
			: tone === 'full' || tone === 'high' ? 'text-red-500'
			: tone === 'warn' ? 'text-amber-500'
			: tone === 'ok' ? 'text-emerald-500'
			: 'text-slate-400'
	);
	const textClass = $derived(tone === 'full' || tone === 'high' ? 'text-red-500' : tone === 'warn' ? 'text-amber-500' : 'text-slate-500');

	const title = $derived.by(() => {
		if (!quota) return 'Usage limits';
		if (snapshot?.status === 'needs_reauth') return `${quota.accountName}: sign in again to read usage limits`;
		if (snapshot?.warning) return `${quota.accountName}: ${snapshot.warning}`;
		if (tightest && label) return `${quota.accountName}. ${tightest.label}: ${label} left`;
		return `${quota.accountName}: usage limits`;
	});

	const chatSessionId = $derived(sessionState.currentSession?.id ?? null);
	const sessionTotals = $derived(chatSessionId ? usageState.sessionTotals[chatSessionId] ?? null : null);

	let showPopover = $state(false);
	let containerRef = $state<HTMLDivElement | null>(null);
	let now = $state(Date.now());
	let stopWatching: (() => void) | null = null;

	onMount(() => {
		stopWatching = watchQuotas();
	});
	onDestroy(() => stopWatching?.());

	// Spend of the chat on screen: fetched when it changes, kept live by `usage:recorded`.
	$effect(() => {
		if (chatSessionId && !usageState.sessionTotals[chatSessionId]) void loadSessionTotals(chatSessionId);
	});

	$effect(() => {
		if (!showPopover) return;
		now = Date.now();
		const tick = setInterval(() => { now = Date.now(); }, 30_000);
		const handleClickOutside = (e: MouseEvent) => {
			if (containerRef && !containerRef.contains(e.target as Node)) showPopover = false;
		};
		document.addEventListener('click', handleClickOutside, true);
		return () => {
			clearInterval(tick);
			document.removeEventListener('click', handleClickOutside, true);
		};
	});

	function togglePopover(e: MouseEvent) {
		e.stopPropagation();
		showPopover = !showPopover;
		// Opening is a good moment to make sure the numbers are current.
		if (showPopover && quota) void refreshQuota(quota.engine, quota.accountId);
	}

	function openAllUsage() {
		showPopover = false;
		openUsageSettings('limits');
	}
</script>

{#if quota}
	<div class="relative" bind:this={containerRef}>
		<button
			type="button"
			class="flex items-center justify-center gap-1 px-1.5 @max-[26rem]:px-0 {isMobile ? 'h-8 @max-[26rem]:w-9' : 'h-6 @max-[26rem]:w-7'} bg-transparent border-none rounded-md text-slate-500 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 group"
			onclick={togglePopover}
			{title}
			aria-label="Usage limits"
		>
			<Icon name={batteryIcon(used, needsAttention)} class="{isMobile ? 'w-4.5 h-4.5' : 'w-4 h-4'} {iconClass} shrink-0" />
			{#if label}
				<span class="text-2xs font-medium tabular-nums @max-[26rem]:hidden {textClass} group-hover:text-slate-900 dark:group-hover:text-slate-100 transition-colors">{label}</span>
			{/if}
		</button>

		{#if showPopover}
			<div class="fixed inset-0 z-40" onclick={() => showPopover = false}></div>
			<div class="absolute top-full right-0 mt-2 z-50 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-lg w-76 max-w-[calc(100vw-1.5rem)] max-h-[75vh] overflow-y-auto divide-y divide-slate-200 dark:divide-slate-700">
				<section class="p-3.5 space-y-3">
					<div class="flex items-center gap-2">
						<Icon name="lucide:battery-medium" class="w-4 h-4 text-violet-500" />
						<span class="text-xs font-semibold text-slate-900 dark:text-slate-100">Usage limits</span>
					</div>
					<AccountQuotaCard {quota} {sharedWith} {now} size="sm" showEngine={false} />
				</section>

				{#if sessionTotals && sessionTotals.turns > 0}
					<section class="p-3.5 space-y-1.5">
						<div class="flex justify-between items-center">
							<span class="text-xs font-semibold text-slate-900 dark:text-slate-100">This chat</span>
							<span class="text-xs font-mono font-semibold text-slate-800 dark:text-slate-200 tabular-nums">{formatUsd(sessionTotals.costUsd)}</span>
						</div>
						<div class="grid grid-cols-2 gap-x-3 gap-y-0.5 text-2xs text-slate-500 tabular-nums">
							<span>Input {formatTokens(sessionTotals.inputTokens)}</span>
							<span>Output {formatTokens(sessionTotals.outputTokens)}</span>
							<span>Cache read {formatTokens(sessionTotals.cacheReadTokens)}</span>
							<span>Cache write {formatTokens(sessionTotals.cacheWriteTokens)}</span>
						</div>
						{#if sessionTotals.subscriptionCostUsd > 0}
							<p class="text-2xs text-slate-400 dark:text-slate-500 leading-snug">Subscription use, shown at API prices. Not charged.</p>
						{:else if sessionTotals.estimatedCostUsd > 0}
							<p class="text-2xs text-slate-400 dark:text-slate-500 leading-snug">Estimated from list prices.</p>
						{/if}
					</section>
				{/if}

				<div class="p-1.5">
					<button
						type="button"
						class="flex items-center justify-center gap-1.5 w-full px-3 py-1.5 text-xs font-medium rounded-md text-slate-700 dark:text-slate-300 hover:bg-violet-100 hover:text-violet-700 dark:hover:bg-violet-900/30 dark:hover:text-violet-300 transition-colors"
						onclick={openAllUsage}
					>
						<Icon name="lucide:chart-column" class="w-3.5 h-3.5" />
						All accounts and spend
					</button>
				</div>
			</div>
		{/if}
	</div>
{/if}

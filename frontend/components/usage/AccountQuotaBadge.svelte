<!--
  A small badge on an engine account row (Settings → Engines): what is left
  on the account at a glance, or, when the provider rejected the credential,
  a button that starts the fix right there (sign in again / update the key).
-->

<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import {
		batteryIcon,
		formatResetIn,
		openUsageSettings,
		quotaOf,
		tightestWindow,
		usageTone,
		watchQuotas,
		windowUsedPercent
	} from '$frontend/stores/features/usage.svelte';
	import type { EngineType } from '$shared/types/unified';

	interface Props {
		engine: EngineType;
		accountId: number;
		/** Start the fix in place (open the edit form with sign-in started, or with the key field). */
		onFix: () => void;
	}

	const { engine, accountId, onFix }: Props = $props();

	let stopWatching: (() => void) | null = null;
	onMount(() => { stopWatching = watchQuotas(); });
	onDestroy(() => stopWatching?.());

	const quota = $derived(quotaOf(engine, accountId));
	const snapshot = $derived(quota?.snapshot ?? null);
	const tightest = $derived(snapshot ? tightestWindow(snapshot.windows) : null);
	const used = $derived(tightest ? windowUsedPercent(tightest) : null);
	const tone = $derived(tightest?.exhausted ? 'full' : usageTone(used));
</script>

{#if snapshot?.status === 'needs_reauth'}
	<button
		type="button"
		class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-3xs font-semibold shrink-0 bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 hover:bg-amber-200 dark:hover:bg-amber-800/40 transition-colors"
		title={snapshot.message ?? undefined}
		onclick={onFix}
	>
		<Icon name="lucide:battery-warning" class="w-3 h-3" />
		{quota?.auth === 'api_key' ? 'Update key' : 'Sign in again'}
	</button>
{:else if snapshot?.status === 'error'}
	<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-3xs font-semibold shrink-0 bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300" title={snapshot.message ?? undefined}>
		<Icon name="lucide:circle-alert" class="w-3 h-3" />
		Limits unavailable
	</span>
{:else if snapshot?.warning}
	<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-3xs font-semibold shrink-0 bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300" title={snapshot.warning}>
		<Icon name="lucide:battery-warning" class="w-3 h-3" />
		No credit
	</span>
{:else if tightest && used !== null}
	<button
		type="button"
		class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-3xs font-semibold shrink-0 transition-colors {tone === 'full' || tone === 'high' ? 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300' : tone === 'warn' ? 'bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300' : 'bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300'} hover:opacity-80"
		title="{tightest.label}: {Math.max(0, Math.round(100 - used))}% left{tightest.resetsAt ? `, resets ${formatResetIn(tightest.resetsAt)}` : ''}. Click for all limits."
		onclick={() => openUsageSettings('limits')}
	>
		<Icon name={batteryIcon(used)} class="w-3 h-3" />
		{Math.max(0, Math.round(100 - used))}% left
	</button>
{/if}

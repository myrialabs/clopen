<!--
  One quota window: label, how much is left, a bar of how much is used, the
  amount, and when it resets. Shared by the chat-header popover (`sm`) and
  Settings → Usage (`md`).
-->

<script lang="ts">
	import type { QuotaWindow } from '$shared/types/usage';
	import { formatResetIn, formatWindowAmount, usageTone, windowUsedPercent } from '$frontend/stores/features/usage.svelte';

	interface Props {
		window: QuotaWindow;
		/** Re-read the countdown against this clock (ticks in the parent). */
		now?: number;
		size?: 'sm' | 'md';
	}

	const { window, now = Date.now(), size = 'md' }: Props = $props();

	const used = $derived(windowUsedPercent(window));
	const tone = $derived(window.exhausted ? 'full' : usageTone(used));
	const barClass = $derived(
		tone === 'full' || tone === 'high' ? 'bg-red-500'
			: tone === 'warn' ? 'bg-amber-500'
			: tone === 'none' ? 'bg-slate-400'
			: 'bg-emerald-500'
	);
	const leftClass = $derived(
		tone === 'full' || tone === 'high' ? 'text-red-600 dark:text-red-400 font-semibold'
			: tone === 'warn' ? 'text-amber-600 dark:text-amber-400 font-medium'
			: 'text-slate-600 dark:text-slate-300'
	);
	const leftText = $derived.by(() => {
		if (window.exhausted) return 'Limit reached';
		if (window.unlimited) return 'Unlimited';
		if (used === null) return '';
		return `${Math.max(0, Math.round(100 - used))}% left`;
	});
	const resetText = $derived(formatResetIn(window.resetsAt, now));
	const resetTitle = $derived(window.resetsAt ? `Resets ${new Date(window.resetsAt).toLocaleString()}` : undefined);

	// Same reading size in the popover and in Settings; only the bar differs.
	const labelSize = 'text-xs';
	const metaSize = 'text-2xs';
</script>

<div class="space-y-1">
	<div class="flex items-baseline justify-between gap-3">
		<span class="{labelSize} font-medium text-slate-800 dark:text-slate-200 truncate">{window.label}</span>
		<span class="{labelSize} tabular-nums shrink-0 {leftClass}">{leftText}</span>
	</div>
	<div class="w-full {size === 'sm' ? 'h-1.5' : 'h-2'} bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden">
		<div class="{barClass} h-full rounded-full transition-all duration-500" style="width: {window.unlimited ? 0 : Math.min(used ?? 0, 100)}%"></div>
	</div>
	<div class="flex items-center justify-between gap-3 {metaSize} text-slate-500 dark:text-slate-400">
		<span class="tabular-nums">{formatWindowAmount(window)}</span>
		{#if resetText}
			<span class="tabular-nums" title={resetTitle}>Resets {resetText}</span>
		{/if}
	</div>
</div>

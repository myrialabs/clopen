<!--
  The strip above the app, for what is true right now rather than what just
  happened (that is a toast): no connection, an update, a full disk, memory
  still downloading. One at a time, see `stores/ui/app-banners.svelte.ts`.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { prefersReducedMotion } from 'svelte/motion';
	import { slide } from 'svelte/transition';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { memoryReadinessStore } from '$frontend/stores/features/memory-readiness.svelte';
	import { currentBanner, type AppBannerContent } from '$frontend/stores/ui/app-banners.svelte';
	import { updateState } from '$frontend/stores/ui/update.svelte';

	onMount(() => memoryReadinessStore.subscribe());

	let now = $state(Date.now());
	$effect(() => {
		if (!updateState.countdownEndsAt) return;
		now = Date.now();
		const timer = setInterval(() => (now = Date.now()), 250);
		return () => clearInterval(timer);
	});

	const banner = $derived(currentBanner(now));

	// Toasts sit below the first row of buttons, which this moves down.
	let height = $state(0);
	$effect(() => {
		document.documentElement.style.setProperty('--banner-height', `${banner ? height : 0}px`);
	});

	const TONE: Record<AppBannerContent['tone'], { strip: string; icon: string }> = {
		neutral: { strip: 'bg-violet-500/8 border-violet-500/20', icon: 'text-violet-600 dark:text-violet-400' },
		success: { strip: 'bg-green-500/10 border-green-500/25', icon: 'text-green-600 dark:text-green-400' },
		warning: { strip: 'bg-amber-500/10 border-amber-500/30', icon: 'text-amber-600 dark:text-amber-400' },
		error: { strip: 'bg-red-500/10 border-red-500/30', icon: 'text-red-600 dark:text-red-400' }
	};
</script>

{#if banner}
	{@const tone = TONE[banner.tone]}
	<div class="shrink-0" bind:clientHeight={height} transition:slide={{ duration: prefersReducedMotion.current ? 0 : 220 }}>
		<div class="flex items-center md:justify-center gap-2.5 min-h-10 pl-3 pr-1.5 py-1 border-b {tone.strip}" role="status">
			<Icon name={banner.icon} class="w-4 h-4 shrink-0 {tone.icon} {banner.spinning ? 'animate-spin' : ''}" />
			<p class="flex-1 md:flex-initial m-0 min-w-0 text-sm font-medium text-slate-900 dark:text-slate-100 line-clamp-2 md:line-clamp-1 tabular-nums">
				{banner.text}
				{#if banner.detail}<span class="max-sm:hidden font-normal text-slate-500 dark:text-slate-400">· {banner.detail}</span>{/if}
			</p>

			{#if banner.progress !== undefined}
				<span class="shrink-0 w-24 h-1.5 mr-1.5 rounded-full bg-slate-500/20 overflow-hidden" role="progressbar" aria-valuenow={banner.progress} aria-valuemin={0} aria-valuemax={100} aria-label={banner.text}>
					<span class="block h-full rounded-full bg-violet-500 transition-[width] duration-500" style:width="{banner.progress}%"></span>
				</span>
			{/if}

			{#each banner.actions ?? [] as action (action.label)}
				<button
					type="button"
					class="shrink-0 h-7 pointer-coarse:h-9 px-2.5 border-none rounded-md text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors disabled:opacity-60 disabled:cursor-default
						{action.primary
						? 'bg-violet-600 text-white enabled:hover:bg-violet-700'
						: 'bg-transparent text-slate-600 dark:text-slate-300 enabled:hover:bg-slate-500/15'}"
					disabled={action.disabled}
					onclick={action.run}
				>
					{action.label}
				</button>
			{/each}

			{#if banner.onDismiss}
				<button
					type="button"
					class="flex items-center justify-center w-7 h-7 pointer-coarse:w-9 pointer-coarse:h-9 shrink-0 bg-transparent border-none rounded-md text-slate-500 cursor-pointer transition-colors hover:bg-slate-500/15 hover:text-slate-900 dark:hover:text-slate-100"
					onclick={banner.onDismiss}
					title="Dismiss"
					aria-label="Dismiss"
				>
					<Icon name="lucide:x" class="w-4 h-4" />
				</button>
			{/if}
		</div>
	</div>
{/if}

<!--
  The frame both overviews share: what is being looked at, its key figures,
  and whatever that level has to say below them.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		icon: Snippet;
		title: string;
		/** What kind of thing the title names, and where it is. */
		subtitle: string;
		cards: Array<{ label: string; value: string; icon: IconName; hint?: string }>;
		loading: boolean;
		error: string | null;
		onRefresh: () => void;
		actions?: Snippet;
		children: Snippet;
	}

	const { icon, title, subtitle, cards, loading, error, onRefresh, actions, children }: Props = $props();
</script>

<div class="flex flex-col h-full min-h-0">
	<div class="flex items-center gap-3 px-4 py-3 border-b border-slate-200 dark:border-slate-800 shrink-0">
		{@render icon()}
		<div class="flex-1 min-w-0 leading-tight">
			<h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate m-0">{title}</h3>
			<p class="mt-0.5 text-xs text-slate-500 dark:text-slate-400 truncate m-0">{subtitle}</p>
		</div>
		{@render actions?.()}
		<button
			type="button"
			class="flex items-center justify-center gap-1.5 h-7 px-2 pointer-coarse:h-9 pointer-coarse:min-w-9 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors text-sm shrink-0"
			onclick={onRefresh}
			disabled={loading}
			title="Refresh"
			aria-label="Refresh"
		>
			<Icon name={loading ? 'lucide:loader' : 'lucide:refresh-cw'} class="w-3.5 h-3.5 {loading ? 'animate-spin' : ''}" />
			<span class="hidden sm:inline">Refresh</span>
		</button>
	</div>

	<div class="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
		{#if error}
			<div class="flex items-start gap-2 text-sm text-red-600 dark:text-red-400 bg-red-500/10 px-3 py-2 rounded-lg">
				<Icon name="lucide:circle-alert" class="w-4 h-4 mt-0.5 shrink-0" />
				<span class="min-w-0 break-words">{error}</span>
			</div>
		{/if}

		<div class="grid grid-cols-2 sm:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-3">
			{#each cards as card (card.label)}
				<div class="flex flex-col gap-1 p-3 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800 rounded-xl min-w-0">
					<div class="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
						<Icon name={card.icon} class="w-3.5 h-3.5" />
						{card.label}
					</div>
					<div class="text-lg font-semibold text-slate-900 dark:text-slate-100 truncate">{card.value}</div>
					{#if card.hint}
						<div class="text-2xs text-slate-500 dark:text-slate-400 truncate">{card.hint}</div>
					{/if}
				</div>
			{/each}
		</div>

		{@render children()}
	</div>
</div>

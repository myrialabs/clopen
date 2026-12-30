<!-- A group of things to open, as tiles in a grid: the tools, and everything under a phone's "⋯". -->
<script lang="ts" module>
	import type { IconName } from '$shared/types/ui/icons';

	export interface MenuTile {
		label: string;
		icon: IconName;
		run: () => void;
		/** Tooltip, where the label does not say it all. */
		title?: string;
		/** Live connections or the like, shown as a badge. */
		count?: number;
		/** Colour of the icon while there is something to notice. */
		accent?: string;
	}
</script>

<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';

	interface Props {
		name?: string;
		tiles: MenuTile[];
		columns?: 2 | 3;
	}

	const { name, tiles, columns = 3 }: Props = $props();
</script>

<section class="px-3">
	{#if name}
		<h3 class="mb-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">{name}</h3>
	{/if}
	<div class="grid gap-2 {columns === 2 ? 'grid-cols-2' : 'grid-cols-3'}">
		{#each tiles as tile (tile.label)}
			<button
				type="button"
				class="flex flex-col items-center justify-center gap-1.5 min-w-0 h-16 px-1 bg-slate-500/8 dark:bg-slate-400/10 border-none rounded-xl cursor-pointer transition-colors hover:bg-violet-500/15 active:bg-violet-500/20"
				onclick={tile.run}
				title={tile.title}
			>
				<span class="relative flex">
					<Icon name={tile.icon} class="w-5 h-5 {tile.accent ?? 'text-slate-600 dark:text-slate-300'}" />
					{#if tile.count}
						<span class="absolute -top-1.5 -right-2.5 px-1 min-w-3.5 h-3.5 rounded-full bg-white dark:bg-slate-700 text-3xs leading-3.5 font-semibold text-center {tile.accent}">{tile.count}</span>
					{/if}
				</span>
				<!-- One line only: a wrapping label would make its tile taller than the rest. -->
				<span class="w-full truncate text-center text-xs leading-tight font-medium text-slate-800 dark:text-slate-200">{tile.label}</span>
			</button>
		{/each}
	</div>
</section>

<!-- The tools as tiles. The icon and label only; what a tool does is its tooltip. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import { toolGroups, type ToolItem } from './tools';

	interface Props {
		/** A tool was picked; the menu around the tiles closes. */
		onPick: () => void;
	}

	const { onPick }: Props = $props();

	const groups = $derived(toolGroups());

	function select(item: ToolItem) {
		onPick();
		item.onClick();
	}
</script>

<div class="flex flex-col py-2">
	{#each groups as group, groupIndex (group.name)}
		{#if groupIndex > 0}
			<div class="my-2 mx-3 border-t border-slate-200 dark:border-slate-800"></div>
		{/if}
		<div class="px-3 pb-1.5 text-xs font-medium text-violet-600 dark:text-violet-400 uppercase tracking-wide">
			{group.name}
		</div>
		<div class="grid grid-cols-3 gap-1.5 px-3">
			{#each group.items as item (item.label)}
				<button
					type="button"
					class="flex flex-col items-center gap-1.5 {viewport.isPhone ? 'py-2.5' : 'py-2'} px-1 bg-transparent border border-slate-200 dark:border-slate-800 rounded-lg cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:border-violet-500/20"
					onclick={() => select(item)}
					title={item.description}
				>
					<div class="relative">
						<Icon name={item.icon} class="w-5 h-5 {item.count > 0 || item.accentWhenActive ? item.accent : 'text-slate-500 dark:text-slate-400'}" />
						{#if item.count > 0}
							<span
								class="absolute -top-1.5 -right-2.5 px-1 min-w-3.5 h-3.5 rounded-full bg-slate-100 dark:bg-slate-700 text-3xs leading-3.5 font-semibold text-center {item.accent}"
							>
								{item.count}
							</span>
						{/if}
					</div>
					<!-- One line only: a wrapping label would make its tile taller than the rest of the row. -->
					<span class="w-full text-xs leading-tight font-medium text-center text-slate-800 dark:text-slate-200 truncate">
						{item.label}
					</span>
				</button>
			{/each}
		</div>
	{/each}
</div>

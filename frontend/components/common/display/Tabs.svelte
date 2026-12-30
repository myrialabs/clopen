<!-- The parts of one page, one shown at a time. -->
<script lang="ts" generics="T extends string">
	import Icon from './Icon.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		tabs: readonly { id: T; label: string; icon?: IconName; count?: number }[];
		active: T;
		onChange: (id: T) => void;
		label?: string;
	}

	const { tabs, active, onChange, label }: Props = $props();
</script>

<div class="flex w-fit max-w-full gap-1 p-1 overflow-x-auto no-scrollbar rounded-lg bg-slate-100 dark:bg-slate-800/70" role="tablist" aria-label={label}>
	{#each tabs as tab (tab.id)}
		<button
			type="button"
			role="tab"
			aria-selected={active === tab.id}
			class="flex items-center gap-1.5 shrink-0 px-3 py-1.5 pointer-coarse:py-2 border-none rounded-md text-sm font-medium whitespace-nowrap cursor-pointer transition-colors
				{active === tab.id
				? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm'
				: 'bg-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'}"
			onclick={() => onChange(tab.id)}
		>
			{#if tab.icon}<Icon name={tab.icon} class="w-4 h-4 {active === tab.id ? 'text-violet-600 dark:text-violet-400' : ''}" />{/if}
			{tab.label}
			{#if tab.count}<span class="font-normal opacity-70">{tab.count}</span>{/if}
		</button>
	{/each}
</div>

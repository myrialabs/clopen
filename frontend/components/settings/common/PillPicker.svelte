<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';

	/**
	 * Pick several from a short list, as compact pills that wrap. `allWhenEmpty`
	 * shows every pill as picked while nothing is, for settings where "none
	 * chosen" means "all of them" (the engines a skill runs on).
	 */
	interface Props {
		options: { id: string; label: string }[];
		selected: string[];
		allWhenEmpty?: boolean;
		onToggle: (id: string) => void;
	}

	const { options, selected, allWhenEmpty = false, onToggle }: Props = $props();
</script>

<div class="flex flex-wrap gap-1.5">
	{#each options as option (option.id)}
		{@const on = (allWhenEmpty && selected.length === 0) || selected.includes(option.id)}
		<button
			type="button"
			class="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-full border transition-colors
				{on ? 'border-violet-500/50 bg-violet-500/10 text-violet-700 dark:text-violet-300' : 'border-slate-200 dark:border-slate-700 text-slate-500 hover:border-slate-300 dark:hover:border-slate-600'}"
			onclick={() => onToggle(option.id)}
		>
			<Icon name={on ? 'lucide:check' : 'lucide:plus'} class="w-3 h-3" />
			{option.label}
		</button>
	{/each}
</div>

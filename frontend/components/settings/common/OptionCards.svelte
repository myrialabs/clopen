<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';

	/**
	 * Pick one of a few choices, each a small card with a line saying what it
	 * means — so the choice explains itself instead of leaning on a hint
	 * underneath.
	 */
	interface Option {
		id: string;
		label: string;
		detail: string;
	}

	interface Props {
		options: Option[];
		value: string;
		onChange: (id: string) => void;
	}

	const { options, value, onChange }: Props = $props();
</script>

<div class="grid gap-2" style="grid-template-columns: repeat({options.length}, minmax(0, 1fr));" role="radiogroup">
	{#each options as option (option.id)}
		{@const active = option.id === value}
		<button
			type="button"
			role="radio"
			aria-checked={active}
			class="relative flex flex-col items-start gap-1 min-w-0 p-2.5 text-left rounded-lg border transition-colors
				{active
					? 'border-violet-500 bg-violet-500/10 ring-1 ring-violet-500/30'
					: 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'}"
			onclick={() => onChange(option.id)}
		>
			<span class="flex items-center gap-1.5 min-w-0 w-full">
				<span class="text-xs font-semibold truncate {active ? 'text-violet-700 dark:text-violet-300' : 'text-slate-700 dark:text-slate-300'}">{option.label}</span>
				{#if active}
					<Icon name="lucide:circle-check" class="w-3.5 h-3.5 shrink-0 ml-auto text-violet-600 dark:text-violet-400" />
				{/if}
			</span>
			<span class="text-[11px] leading-snug text-slate-500 dark:text-slate-400 line-clamp-2">{option.detail}</span>
		</button>
	{/each}
</div>

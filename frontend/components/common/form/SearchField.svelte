<!-- The search box above a list. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';

	interface Props {
		value: string;
		placeholder: string;
		/** Results are still coming in. */
		busy?: boolean;
	}

	let { value = $bindable(), placeholder, busy = false }: Props = $props();
</script>

<label class="flex items-center gap-2 h-9 pointer-coarse:h-10 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/60 focus-within:border-violet-500 transition-colors cursor-text">
	<Icon name="lucide:search" class="w-4 h-4 shrink-0 text-slate-400 dark:text-slate-500" />
	<input
		type="text"
		bind:value
		{placeholder}
		aria-label={placeholder}
		autocomplete="off"
		spellcheck="false"
		class="flex-1 min-w-0 bg-transparent border-none outline-none text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500"
	/>
	{#if busy}
		<Icon name="lucide:loader-circle" class="w-4 h-4 shrink-0 animate-spin text-violet-500" />
	{/if}
	{#if value}
		<button
			type="button"
			class="flex items-center justify-center w-6 h-6 -mr-1 shrink-0 bg-transparent border-none rounded-md text-slate-400 cursor-pointer hover:text-slate-700 dark:hover:text-slate-200"
			onclick={() => (value = '')}
			title="Clear search"
			aria-label="Clear search"
		>
			<Icon name="lucide:x" class="w-4 h-4" />
		</button>
	{/if}
</label>

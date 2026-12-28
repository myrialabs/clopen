<script lang="ts">
	/** The search box above a long list of pills or tools. */
	import Icon from '$frontend/components/common/display/Icon.svelte';

	interface Props {
		value: string;
		placeholder: string;
	}

	let { value = $bindable(), placeholder }: Props = $props();
</script>

<label class="flex items-center gap-2 px-2.5 h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus-within:border-violet-500 transition-colors">
	<Icon name="lucide:search" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
	<input
		type="search"
		bind:value
		{placeholder}
		aria-label={placeholder}
		class="flex-1 min-w-0 bg-transparent text-xs outline-none text-slate-800 dark:text-slate-200 placeholder:text-slate-400"
	/>
</label>

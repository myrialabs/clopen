<!-- The box in front of a row while picking. Drawn only: the row takes the click. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';

	const { checked }: { checked: boolean } = $props();
</script>

<span
	class="flex items-center justify-center w-4 h-4 shrink-0 rounded border transition-colors {checked
		? 'bg-violet-600 border-violet-600 text-white'
		: 'border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900'}"
	aria-hidden="true"
>
	{#if checked}<Icon name="lucide:check" class="w-3 h-3" />{/if}
</span>

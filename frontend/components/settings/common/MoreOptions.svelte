<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';

	/** The settings most people never need, folded away below a form. */
	interface Props {
		open?: boolean;
		children: Snippet;
	}

	let { open = $bindable(false), children }: Props = $props();
</script>

<div class="border-t border-slate-200 dark:border-slate-800 pt-3 space-y-4">
	<button
		type="button"
		class="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-700 dark:hover:text-slate-300"
		onclick={() => (open = !open)}
	>
		<Icon name={open ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3.5 h-3.5" />
		More options
	</button>
	{#if open}
		{@render children()}
	{/if}
</div>

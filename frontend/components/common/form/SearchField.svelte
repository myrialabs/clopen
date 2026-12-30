<!-- The search box above a list. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';

	interface Props {
		value: string;
		placeholder: string;
		/** Results are still coming in. */
		busy?: boolean;
		/** For a toolbar of small buttons. */
		compact?: boolean;
		/** For a search that waits for Enter. */
		onEnter?: () => void;
		input?: HTMLInputElement;
	}

	let { value = $bindable(), placeholder, busy = false, compact = false, onEnter, input = $bindable() }: Props = $props();

	// Escape empties the search first; on an empty one it closes the view it is in.
	function handleKeydown(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key === 'Enter' && onEnter) {
			event.preventDefault();
			onEnter();
		} else if (event.key === 'Escape' && value) {
			event.preventDefault();
			event.stopPropagation();
			value = '';
		}
	}
</script>

<label class="flex items-center {compact ? 'gap-1.5 h-8 px-2.5' : 'gap-2 h-9 px-3'} pointer-coarse:h-10 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/60 focus-within:border-violet-500 transition-colors cursor-text">
	<Icon name="lucide:search" class="w-4 h-4 shrink-0 text-slate-400 dark:text-slate-500" />
	<input
		type="text"
		bind:value
		bind:this={input}
		onkeydown={handleKeydown}
		data-escape-closes={value ? undefined : true}
		data-escape-clears={value ? true : undefined}
		{placeholder}
		aria-label={placeholder}
		autocomplete="off"
		spellcheck="false"
		class="flex-1 min-w-0 bg-transparent border-none outline-none {compact ? 'text-xs' : 'text-sm'} text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500"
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

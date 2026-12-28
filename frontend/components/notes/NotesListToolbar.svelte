<!-- Search, select, and what else a tab can do to its list. One bar for both tabs, so they line up. -->
<script lang="ts" module>
	/** Every control in the bar, and in the bar only: 32px, bordered, on the same surface. */
	export const TOOLBAR_CONTROL =
		'h-8 shrink-0 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-xs text-slate-700 dark:text-slate-200 outline-none transition-colors focus:border-violet-500 disabled:opacity-40';
	export const TOOLBAR_BUTTON = `${TOOLBAR_CONTROL} flex items-center justify-center gap-1.5 hover:border-violet-400 hover:text-violet-600 dark:hover:text-violet-400`;
</script>

<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { exitSelection, notesState, startSelection } from '$frontend/stores/features/notes.svelte';

	interface Props {
		/** What is listed: "notes" or "tasks". */
		noun: string;
		/** Controls after the search box and before Select. */
		filter?: Snippet;
		/** Controls that add something, at the end. */
		actions?: Snippet;
	}

	const { noun, filter, actions }: Props = $props();
</script>

<div class="flex items-center gap-2 px-3 py-2 shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
	<label class="{TOOLBAR_CONTROL} !shrink flex-1 min-w-0 md:max-w-72 flex items-center gap-2 px-2.5 focus-within:border-violet-500">
		<Icon name="lucide:search" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
		<input
			type="text"
			bind:value={notesState.search}
			placeholder="Search {noun}…"
			aria-label="Search {noun}"
			class="flex-1 min-w-0 bg-transparent border-none outline-none placeholder:text-slate-400"
		/>
	</label>
	{@render filter?.()}
	<button
		type="button"
		onclick={() => (notesState.selecting ? exitSelection() : startSelection())}
		aria-pressed={notesState.selecting}
		aria-label="Select {noun}"
		title="Select {noun}"
		class="{TOOLBAR_BUTTON} w-8 {notesState.selecting ? '!border-violet-500 text-violet-600 dark:text-violet-400' : ''}"
	>
		<Icon name="lucide:list-checks" class="w-3.5 h-3.5" />
	</button>
	{@render actions?.()}
</div>

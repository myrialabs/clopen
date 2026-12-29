<script lang="ts">
	import SearchField from '$frontend/components/common/form/SearchField.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import BulkButton from './BulkButton.svelte';
	import { SEARCH_THRESHOLD, bulkLabel, matchItems, setPicked, setPickedAllWhenEmpty } from '$frontend/utils/pick-list';
	import type { IconName } from '$shared/types/ui/icons';

	/**
	 * Pick several from a list, as compact pills that wrap, with one button for
	 * all of them and a search once the list is long. `allWhenEmpty` shows every
	 * pill as picked while nothing is, for settings where "none chosen" means
	 * "all of them" (the engines a skill runs on); such a list can't be cleared.
	 */
	interface Props {
		label: string;
		icon?: IconName;
		hint?: string;
		options: { id: string; label: string }[];
		selected: string[];
		allWhenEmpty?: boolean;
		/** Show how many are picked next to the label. */
		showCount?: boolean;
		emptyText?: string;
		onChange: (selected: string[]) => void;
	}

	const {
		label,
		icon,
		hint,
		options,
		selected,
		allWhenEmpty = false,
		showCount = false,
		emptyText = 'None available.',
		onChange
	}: Props = $props();

	let query = $state('');

	const searchable = $derived(options.length > SEARCH_THRESHOLD);
	const searching = $derived(searchable && query.trim() !== '');
	const visible = $derived(searching ? matchItems(options, query, option => option.label) : options);
	const picked = $derived(new Set(allWhenEmpty && selected.length === 0 ? options.map(o => o.id) : selected));
	const allOn = $derived(visible.length > 0 && visible.every(option => picked.has(option.id)));
	const showBulk = $derived(options.length > 1 && visible.length > 0 && !(allWhenEmpty && allOn));

	function set(ids: string[], on: boolean) {
		onChange(
			allWhenEmpty
				? setPickedAllWhenEmpty(selected, ids, on, options.map(o => o.id))
				: setPicked(selected, ids, on)
		);
	}
</script>

<div class="space-y-1.5" role="group" aria-label={label}>
	<div class="flex items-center gap-2">
		<p class="flex items-center gap-1.5 text-sm font-semibold text-slate-700 dark:text-slate-300">
			{#if icon}<Icon name={icon} class="w-4 h-4" />{/if}
			{label}
			{#if showCount && selected.length > 0}
				<span class="text-[10px] px-1.5 py-0.5 rounded bg-violet-100 dark:bg-violet-900/40 text-violet-600 dark:text-violet-300">{selected.length}</span>
			{/if}
		</p>
		{#if showBulk}
			<BulkButton
				label={bulkLabel(allOn, searching ? visible.length : null)}
				of={label}
				onclick={() => set(visible.map(option => option.id), !allOn)}
			/>
		{/if}
	</div>
	{#if hint}<p class="text-[11px] text-slate-400">{hint}</p>{/if}

	{#if searchable}
		<SearchField bind:value={query} placeholder="Search {label.toLowerCase()}…" />
	{/if}

	{#if options.length === 0}
		<p class="text-xs text-slate-400 dark:text-slate-500">{emptyText}</p>
	{:else if visible.length === 0}
		<p class="text-xs text-slate-400 dark:text-slate-500">Nothing matches “{query.trim()}”.</p>
	{:else}
		<div class="flex flex-wrap gap-1.5">
			{#each visible as option (option.id)}
				{@const on = picked.has(option.id)}
				<button
					type="button"
					aria-pressed={on}
					class="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-full border transition-colors
						{on ? 'border-violet-500/50 bg-violet-500/10 text-violet-700 dark:text-violet-300' : 'border-slate-200 dark:border-slate-700 text-slate-500 hover:border-slate-300 dark:hover:border-slate-600'}"
					onclick={() => set([option.id], !on)}
				>
					<Icon name={on ? 'lucide:check' : 'lucide:plus'} class="w-3 h-3" />
					{option.label}
				</button>
			{/each}
		</div>
	{/if}
</div>

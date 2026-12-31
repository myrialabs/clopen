<script lang="ts">
	/**
	 * The files to pick from: each once with everything the chat did to it, or
	 * under the message that asked for the change.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Tabs from '$frontend/components/common/display/Tabs.svelte';
	import SearchField from '$frontend/components/common/form/SearchField.svelte';
	import { turnId, type NetFileChange, type TurnChanges, type TurnFileChange } from '$frontend/stores/features/ai-changes.svelte';
	import ChangedFileRow from './ChangedFileRow.svelte';
	import { messageMeta } from './change-labels';
	import type { ChangesTab, Selection } from './changes-selection';

	interface Props {
		tab: ChangesTab;
		onTab: (tab: ChangesTab) => void;
		/** What the filters leave of each reading. */
		files: NetFileChange[];
		turns: Array<{ turn: TurnChanges; files: TurnFileChange[] }>;
		/** Every changed file, filters aside. */
		fileCount: number;
		messageCount: number;
		totals: { insertions: number; deletions: number };
		selected: Selection | null;
		onPick: (selection: Selection) => void;
		loading: boolean;
		search: string;
		uncommittedOnly: boolean;
		/** The files on disk are this chat's, so what is uncommitted can be told. */
		live: boolean;
	}

	let {
		tab, onTab, files, turns, fileCount, messageCount, totals, selected, onPick, loading,
		search = $bindable(), uncommittedOnly = $bindable(), live
	}: Props = $props();

	/** Messages folded shut or open by hand; the newest starts open. */
	let folded = $state<Record<string, boolean>>({});
	const isOpen = (turn: TurnChanges, index: number) =>
		search.trim() !== '' || !(folded[turnId(turn)] ?? index > 0);

	// The message a selected file is under is always unfolded.
	$effect(() => {
		if (selected?.turn) folded[turnId(selected.turn)] = false;
	});

	const empty = $derived(tab === 'all' ? files.length === 0 : turns.length === 0);

	let listElement = $state<HTMLDivElement | null>(null);

	// Stepping through files with the button keeps the open one in sight.
	$effect(() => {
		void selected;
		listElement?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' });
	});

	/**
	 * Up and down move between rows, the way a file tree does. Landing on a file
	 * opens it, so a list can be read top to bottom without the mouse; landing on
	 * a message only focuses it (Enter or Space toggles it).
	 */
	function handleKeydown(event: KeyboardEvent) {
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		const rows = Array.from(listElement?.querySelectorAll<HTMLButtonElement>('[data-row]') ?? []);
		if (rows.length === 0) return;
		event.preventDefault();

		const step = event.key === 'ArrowDown' ? 1 : -1;
		const current = rows.indexOf(document.activeElement as HTMLButtonElement);
		const next = current === -1 ? (step > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, current + step));
		if (next === current) return;
		rows[next].focus();
		rows[next].scrollIntoView({ block: 'nearest' });
		if (rows[next].dataset.row === 'file') rows[next].click();
	}
</script>

<div class="flex flex-col gap-2 p-3 shrink-0 border-b border-slate-200 dark:border-slate-800">
	<Tabs
		tabs={[{ id: 'all', label: 'All changes', count: fileCount }, { id: 'message', label: 'By message', count: messageCount }]}
		active={tab}
		onChange={onTab}
		label="How to list the changes"
	/>
	<div class="flex items-center gap-2">
		<div class="flex-1 min-w-0"><SearchField bind:value={search} placeholder="Filter files or messages…" /></div>
		{#if live}
			<button
				type="button"
				onclick={() => (uncommittedOnly = !uncommittedOnly)}
				aria-pressed={uncommittedOnly}
				aria-label="Show only uncommitted changes"
				title="Show only uncommitted changes"
				class="flex items-center justify-center w-8 h-8 pointer-coarse:w-10 pointer-coarse:h-10 shrink-0 rounded-lg border-none cursor-pointer transition-colors {uncommittedOnly
					? 'text-violet-600 dark:text-violet-400 bg-violet-500/10'
					: 'bg-transparent text-slate-400 hover:text-violet-600 hover:bg-violet-500/10'}"
			>
				<Icon name="lucide:circle-dot" class="w-4 h-4" />
			</button>
		{/if}
	</div>
</div>

<div class="flex-1 min-h-0 overflow-y-auto p-2 flex flex-col gap-0.5" bind:this={listElement} onkeydown={handleKeydown} role="presentation">
	{#if loading && messageCount === 0}
		<div class="flex items-center justify-center py-10">
			<Icon name="lucide:loader-circle" class="w-5 h-5 animate-spin text-slate-400" />
		</div>
	{:else if empty}
		<div class="flex flex-col items-center gap-2 py-8 px-3 text-center text-slate-500 dark:text-slate-400">
			<Icon name="lucide:file-diff" class="w-8 h-8 opacity-40" />
			<span class="text-xs">
				{#if search.trim() || uncommittedOnly}
					No file matches these filters
				{:else if tab === 'all' && messageCount > 0}
					Nothing this chat changed is left: it was all undone
				{:else}
					This chat has not changed any files yet
				{/if}
			</span>
		</div>
	{:else if tab === 'all'}
		{#each files as file (file.path)}
			<ChangedFileRow
				{file}
				selected={selected?.turn === null && selected.file.path === file.path}
				onPick={() => onPick({ turn: null, file })}
			/>
		{/each}
	{:else}
		{#each turns as entry, index (turnId(entry.turn))}
			{@const id = turnId(entry.turn)}
			{@const open = isOpen(entry.turn, index)}
			<div class="flex flex-col">
				<button
					type="button"
					onclick={() => (folded[id] = open)}
					data-row="group"
					aria-expanded={open}
					title={entry.turn.promptText}
					class="flex items-start gap-1.5 px-1.5 py-1.5 rounded-md border-none bg-transparent text-left cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors"
				>
					<Icon name={open ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-400" />
					<span class="min-w-0 flex-1">
						<span class="block text-sm font-medium text-slate-800 dark:text-slate-100 truncate">{entry.turn.promptText || 'No text'}</span>
						<span class="block text-xs truncate {entry.turn.turnIndex === null ? 'text-violet-600 dark:text-violet-400' : 'text-slate-400 dark:text-slate-500'}">
							{messageMeta(entry.turn)} · {entry.files.length} {entry.files.length === 1 ? 'file' : 'files'}
						</span>
					</span>
				</button>
				{#if open}
					<div class="flex flex-col gap-0.5 pl-3">
						{#each entry.files as file (file.path)}
							<ChangedFileRow
								{file}
								selected={!!selected?.turn && turnId(selected.turn) === id && selected.file.path === file.path}
								onPick={() => onPick({ turn: entry.turn, file })}
							/>
						{/each}
					</div>
				{/if}
			</div>
		{/each}
	{/if}
</div>

<div
	class="flex items-center gap-2 px-3 py-2 shrink-0 border-t border-slate-200 dark:border-slate-800 text-xs tabular-nums text-slate-500 dark:text-slate-400"
	title="Everything that changed on disk while the AI was working."
>
	<span>{fileCount} {fileCount === 1 ? 'file' : 'files'}</span>
	<span class="text-emerald-600 dark:text-emerald-400">+{totals.insertions}</span>
	<span class="text-red-500">-{totals.deletions}</span>
</div>

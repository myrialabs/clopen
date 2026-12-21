<!--
  The queries a user comes back to, beside the editor: what ran before
  (History) and what they kept by name (Saved).

  Opening either puts it in a tab of its own, so whatever is in the editor
  stays where it is.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import RowActions from '$frontend/components/common/overlay/RowActions.svelte';
	import ConfirmDestructive from '$frontend/components/common/overlay/ConfirmDestructive.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import { dbClientStore } from '$frontend/stores/features/db-client.svelte';
	import { rowContextMenu, type RowActionEntry } from '$frontend/stores/ui/row-menu.svelte';
	import { showError, showInfo, showSuccess } from '$frontend/stores/ui/notification.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import { formatRelativeTime } from '$frontend/utils/format';
	import { debug } from '$shared/utils/logger';
	import type { DbClientQueryHistoryEntry, DbClientSavedQuery } from '$shared/types/db-client';

	interface Props {
		connectionId: string;
		/** Open a query in a new editor tab. */
		onOpen: (query: string, title?: string, savedId?: string) => void;
		onClose: () => void;
	}

	const { connectionId, onOpen, onClose }: Props = $props();

	const PAGE = 50;

	let tab = $state<'history' | 'saved'>('history');
	let search = $state('');
	let history = $state<DbClientQueryHistoryEntry[]>([]);
	let historyTotal = $state(0);
	let loading = $state(false);
	let loadError = $state<string | null>(null);

	let confirmClear = $state(false);
	let deleteSavedOpen = $state(false);
	let deleteTarget = $state<DbClientSavedQuery | null>(null);
	let renameOpen = $state(false);
	let renameValue = $state('');
	let renameTarget = $state<DbClientSavedQuery | null>(null);

	const saved = $derived(dbClientStore.savedQueries[connectionId] ?? []);
	const needle = $derived(search.trim().toLowerCase());
	const shownSaved = $derived(
		needle ? saved.filter((q) => q.name.toLowerCase().includes(needle) || q.query.toLowerCase().includes(needle)) : saved
	);

	function errorText(e: unknown): string {
		return e instanceof Error ? e.message : String(e);
	}

	async function loadHistory(append = false): Promise<void> {
		loading = true;
		loadError = null;
		try {
			const page = await dbClientStore.listHistory(connectionId, {
				search: search.trim() || undefined,
				limit: PAGE,
				offset: append ? history.length : 0
			});
			history = append ? [...history, ...page.items] : page.items;
			historyTotal = page.total;
		} catch (e) {
			loadError = errorText(e);
			debug.error('db-client', 'history load failed:', e);
		} finally {
			loading = false;
		}
	}

	async function loadSaved(): Promise<void> {
		loading = true;
		loadError = null;
		try {
			await dbClientStore.loadSavedQueries(connectionId);
		} catch (e) {
			loadError = errorText(e);
		} finally {
			loading = false;
		}
	}

	// The history is searched on the server (it holds more than one page);
	// saved queries are few and filtered here.
	let searchTimer: ReturnType<typeof setTimeout> | null = null;
	$effect(() => {
		void connectionId;
		const current = tab;
		void search;
		if (searchTimer) clearTimeout(searchTimer);
		if (current === 'saved') {
			void loadSaved();
			return;
		}
		searchTimer = setTimeout(() => void loadHistory(), 250);
		return () => {
			if (searchTimer) clearTimeout(searchTimer);
		};
	});

	async function copy(text: string): Promise<void> {
		if (await copyText(text)) showInfo('Copied', 'The query is on the clipboard.', 2500);
		else showError('Copy failed', 'The clipboard is not available here.');
	}

	function firstLine(query: string): string {
		return query.trim().split('\n')[0].slice(0, 60);
	}

	function historyActions(entry: DbClientQueryHistoryEntry): RowActionEntry[] {
		return [
			{ id: 'open', label: 'Open in a new tab', icon: 'lucide:square-arrow-out-up-right', menuOnly: true, run: () => onOpen(entry.query) },
			{ id: 'copy', label: 'Copy query', icon: 'lucide:copy', menuOnly: true, run: () => void copy(entry.query) },
			{ separator: true },
			{
				id: 'delete',
				label: 'Remove from history',
				icon: 'lucide:trash-2',
				danger: true,
				menuOnly: true,
				run: async () => {
					try {
						await dbClientStore.deleteHistoryEntry(connectionId, entry.id);
						history = history.filter((h) => h.id !== entry.id);
						historyTotal = Math.max(0, historyTotal - 1);
					} catch (e) {
						showError('Could not remove it', errorText(e));
					}
				}
			}
		];
	}

	function savedActions(query: DbClientSavedQuery): RowActionEntry[] {
		return [
			{ id: 'open', label: 'Open in a new tab', icon: 'lucide:square-arrow-out-up-right', menuOnly: true, run: () => onOpen(query.query, query.name, query.id) },
			{ id: 'copy', label: 'Copy query', icon: 'lucide:copy', menuOnly: true, run: () => void copy(query.query) },
			{
				id: 'rename',
				label: 'Rename…',
				icon: 'lucide:pencil',
				menuOnly: true,
				run: () => {
					renameTarget = query;
					renameValue = query.name;
					renameOpen = true;
				}
			},
			{ separator: true },
			{
				id: 'delete',
				label: 'Delete…',
				icon: 'lucide:trash-2',
				danger: true,
				menuOnly: true,
				run: () => {
					deleteTarget = query;
					deleteSavedOpen = true;
				}
			}
		];
	}

	async function doRename(): Promise<void> {
		const target = renameTarget;
		const name = renameValue.trim();
		if (!target || !name || name === target.name) return;
		try {
			await dbClientStore.updateSavedQuery(connectionId, target.id, { name });
			// A tab showing this saved query takes the new name too.
			for (const t of dbClientStore.getView(connectionId).queryTabs) {
				if (t.savedId === target.id) dbClientStore.renameQueryTab(connectionId, t.id, name);
			}
		} catch (e) {
			showError('Could not rename', errorText(e));
		}
	}

	async function doDelete(): Promise<void> {
		const target = deleteTarget;
		if (!target) return;
		try {
			await dbClientStore.deleteSavedQuery(connectionId, target.id);
			showSuccess('Deleted', `"${target.name}" is no longer saved.`);
		} catch (e) {
			showError('Could not delete', errorText(e));
		}
	}

	async function doClear(): Promise<void> {
		try {
			await dbClientStore.clearHistory(connectionId);
			history = [];
			historyTotal = 0;
		} catch (e) {
			showError('Could not clear the history', errorText(e));
		}
	}
</script>

<aside class="flex flex-col min-h-0 h-full bg-white dark:bg-slate-900" aria-label="Query history and saved queries">
	<div class="flex items-center gap-1 px-2 py-1.5 border-b border-slate-200 dark:border-slate-800 shrink-0">
		<div class="flex items-center p-0.5 rounded-md bg-slate-100 dark:bg-slate-800 flex-1" role="tablist">
			{#each [['history', 'History', 'lucide:history'], ['saved', 'Saved', 'lucide:bookmark']] as const as [value, label, icon] (value)}
				<button
					type="button"
					role="tab"
					aria-selected={tab === value}
					class="flex-1 flex items-center justify-center gap-1.5 h-7 pointer-coarse:h-9 rounded text-xs font-semibold transition-colors {tab === value
						? 'bg-white dark:bg-slate-700 text-violet-700 dark:text-violet-300 shadow-sm'
						: 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-200'}"
					onclick={() => (tab = value)}
				>
					<Icon name={icon} class="w-3.5 h-3.5" />
					{label}
				</button>
			{/each}
		</div>
		<button
			type="button"
			class="relative flex items-center justify-center w-7 h-7 pointer-coarse:w-9 pointer-coarse:h-9 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
			onclick={onClose}
			aria-label="Close history and saved queries"
			title="Close"
		>
			<Icon name="lucide:x" class="w-4 h-4" />
		</button>
	</div>

	<div class="px-2 pt-2 pb-1 shrink-0">
		<div class="flex items-center gap-2 px-2.5 bg-slate-100/80 dark:bg-slate-800/60 rounded-md">
			<Icon name="lucide:search" class="w-3.5 h-3.5 text-slate-400 shrink-0" />
			<input
				type="search"
				bind:value={search}
				placeholder={tab === 'history' ? 'Search past queries…' : 'Search saved queries…'}
				aria-label="Search"
				class="py-1.5 pointer-coarse:py-2 flex-1 bg-transparent border-none outline-none text-xs min-w-0"
			/>
		</div>
	</div>

	<div class="@container flex-1 min-h-0 overflow-y-auto px-1 pb-2">
		{#if loadError}
			<div class="m-2 px-2.5 py-2 rounded-md text-xs bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300">{loadError}</div>
		{:else if tab === 'history'}
			{#each history as entry (entry.id)}
				{@const actions = historyActions(entry)}
				<div
					class="flex items-start gap-1 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60"
					role="presentation"
					oncontextmenu={(e) => rowContextMenu(e, actions, firstLine(entry.query))}
				>
					<button
						type="button"
						class="flex-1 min-w-0 text-left px-2 py-1.5 pointer-coarse:py-2.5 bg-transparent border-none cursor-pointer"
						onclick={() => onOpen(entry.query)}
						title="Open in a new tab"
					>
						<code class="block text-xs font-mono text-slate-700 dark:text-slate-200 line-clamp-2 break-all whitespace-pre-wrap">{entry.query.trim()}</code>
						<span class="flex items-center gap-1.5 mt-0.5 text-2xs text-slate-400">
							<span class="w-1.5 h-1.5 rounded-full {entry.status === 'success' ? 'bg-emerald-500' : 'bg-red-500'}" aria-label={entry.status === 'success' ? 'Succeeded' : 'Failed'}></span>
							{formatRelativeTime(entry.executedAt)}
							{#if entry.durationMs != null}<span>· {Math.round(entry.durationMs)} ms</span>{/if}
							{#if entry.rowCount != null && entry.status === 'success'}<span>· {entry.rowCount} rows</span>{/if}
						</span>
					</button>
					<div class="pt-1.5"><RowActions {actions} title={firstLine(entry.query)} /></div>
				</div>
			{:else}
				{#if !loading}
					<div class="px-3 py-6 text-center text-xs text-slate-400">
						{needle ? 'No past query matches.' : 'Queries you run appear here.'}
					</div>
				{/if}
			{/each}
			{#if history.length < historyTotal}
				<button type="button" class="w-full py-2 text-xs text-violet-600 dark:text-violet-400 hover:underline" onclick={() => void loadHistory(true)} disabled={loading}>
					{loading ? 'Loading…' : `Show more (${historyTotal - history.length} left)`}
				</button>
			{/if}
			{#if history.length > 0 && !needle}
				<button type="button" class="w-full py-2 text-xs text-slate-400 hover:text-red-600" onclick={() => (confirmClear = true)}>
					Clear history
				</button>
			{/if}
		{:else}
			{#each shownSaved as query (query.id)}
				{@const actions = savedActions(query)}
				<div
					class="flex items-start gap-1 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60"
					role="presentation"
					oncontextmenu={(e) => rowContextMenu(e, actions, query.name)}
				>
					<button
						type="button"
						class="flex-1 min-w-0 text-left px-2 py-1.5 pointer-coarse:py-2.5 bg-transparent border-none cursor-pointer"
						onclick={() => onOpen(query.query, query.name, query.id)}
						title="Open in a new tab"
					>
						<span class="flex items-center gap-1.5 text-sm font-medium text-slate-800 dark:text-slate-100">
							<Icon name="lucide:bookmark" class="w-3.5 h-3.5 text-violet-500 shrink-0" />
							<span class="truncate">{query.name}</span>
						</span>
						<code class="block mt-0.5 text-2xs font-mono text-slate-500 line-clamp-2 break-all whitespace-pre-wrap">{query.query.trim()}</code>
					</button>
					<div class="pt-1.5"><RowActions {actions} title={query.name} /></div>
				</div>
			{:else}
				{#if !loading}
					<div class="px-3 py-6 text-center text-xs text-slate-400">
						{needle ? 'No saved query matches.' : 'Use Save in the editor to keep a query here.'}
					</div>
				{/if}
			{/each}
		{/if}
	</div>
</aside>

<ConfirmDestructive
	bind:isOpen={confirmClear}
	title="Clear the history?"
	message="Forget every query run on this connection. Saved queries are kept."
	confirmText="Clear"
	onConfirm={doClear}
	onClose={() => (confirmClear = false)}
/>

<ConfirmDestructive
	bind:isOpen={deleteSavedOpen}
	title="Delete saved query?"
	message={`Delete "${deleteTarget?.name ?? ''}"? Tabs that have it open keep their text.`}
	confirmText="Delete"
	onConfirm={doDelete}
	onClose={() => (deleteSavedOpen = false)}
/>

<Dialog
	bind:isOpen={renameOpen}
	onClose={() => (renameOpen = false)}
	title="Rename saved query"
	type="info"
	bind:inputValue={renameValue}
	confirmText="Rename"
	onConfirm={doRename}
/>

<script lang="ts">
	/**
	 * Settings → Storage — the bytes Clopen keeps on this machine.
	 *
	 * Three tabs, each answering one question in plain words: how much is used
	 * and what is safe to free (Overview), every cleanup by what it costs, with
	 * Auto clean beside them (Clean up), and what each project holds (Projects).
	 * Labels avoid internal names; the full story of each cleanup is behind its ⓘ.
	 */
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import {
		loadProjectFolders, loadStorage, rescanStorage, storageStore, subscribeStorage
	} from '$frontend/stores/features/storage.svelte';
	import StorageCleanup from './StorageCleanup.svelte';
	import StorageOverview from './StorageOverview.svelte';
	import StorageProjects from './StorageProjects.svelte';
	import { formatRelative } from './storage-copy';

	type Tab = 'overview' | 'cleanup' | 'projects';

	let tab = $state<Tab>('overview');

	onMount(() => {
		const off = subscribeStorage();
		void loadStorage();
		void loadProjectFolders();
		return off;
	});

	const report = $derived(storageStore.report);
	const status = $derived(storageStore.status);

	const TABS: Array<{ id: Tab; label: string }> = [
		{ id: 'overview', label: 'Overview' },
		{ id: 'cleanup', label: 'Clean up' },
		{ id: 'projects', label: 'Projects' }
	];
</script>

<!-- A size container: the settings pane is far narrower than the viewport, so
     the grids inside break on the pane's width, not the screen's. -->
<div class="py-1 @container">
	<div class="flex items-start justify-between gap-3 mb-4">
		<div class="min-w-0">
			<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1">Storage</h3>
			<p class="text-sm text-slate-600 dark:text-slate-500 truncate">
				{report ? `Scanned ${formatRelative(report.generatedAt)}` : 'What Clopen keeps on this machine'}
			</p>
		</div>
		<button
			type="button"
			onclick={() => { void rescanStorage(); void loadProjectFolders(); }}
			disabled={status.scanning}
			class="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 enabled:hover:border-violet-500/40 enabled:hover:text-violet-600 dark:enabled:hover:text-violet-400 transition-colors cursor-pointer disabled:opacity-50"
		>
			<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5 {status.scanning ? 'animate-spin' : ''}" />
			{status.scanning ? `${status.phase ?? 'Scanning'}${status.progress !== null ? ` ${Math.round(status.progress * 100)}%` : '…'}` : 'Rescan'}
		</button>
	</div>

	{#if status.error && !status.scanning}
		<div class="mb-3 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-900/20 text-xs text-red-600 dark:text-red-400">The last scan failed: {status.error}</div>
	{/if}
	{#if storageStore.error}
		<div class="mb-3 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-900/20 text-xs text-red-600 dark:text-red-400">{storageStore.error}</div>
	{/if}

	<div class="inline-flex gap-1 p-1 mb-4 bg-slate-100 dark:bg-slate-900 rounded-lg">
		{#each TABS as item (item.id)}
			<button
				type="button"
				aria-pressed={tab === item.id}
				onclick={() => (tab = item.id)}
				class="px-3 py-1 text-sm font-semibold rounded-md transition-colors cursor-pointer
				{tab === item.id ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm' : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}"
			>
				{item.label}
			</button>
		{/each}
	</div>

	{#if !report}
		<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-5 animate-pulse">
			<div class="h-6 w-32 bg-slate-200 dark:bg-slate-700 rounded mb-3"></div>
			<div class="h-2 w-full bg-slate-200 dark:bg-slate-700 rounded mb-4"></div>
			<div class="grid grid-cols-2 gap-2">
				{#each Array(6) as _, i (i)}
					<div class="h-3 bg-slate-200 dark:bg-slate-700 rounded"></div>
				{/each}
			</div>
		</div>
	{:else if tab === 'overview'}
		<StorageOverview />
	{:else if tab === 'cleanup'}
		<StorageCleanup />
	{:else}
		<StorageProjects />
	{/if}
</div>

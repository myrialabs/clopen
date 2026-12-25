<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import type { IconName } from '$shared/types/ui/icons';
	import GitSyncSettings from './git-sync/GitSyncSettings.svelte';
	import SyncDatabaseSettings from './SyncDatabaseSettings.svelte';
	import SyncBackups from './SyncBackups.svelte';

	type Tab = 'git' | 'database' | 'backups';
	let tab = $state<Tab>('git');
	const tabs: Array<{ id: Tab; label: string; icon: IconName }> = [
		{ id: 'git', label: 'Git Sync', icon: 'lucide:git-branch' },
		{ id: 'database', label: 'Database', icon: 'lucide:database' },
		{ id: 'backups', label: 'Backups', icon: 'lucide:archive' }
	];
</script>

<section class="py-1 @container">
	<div class="mb-4">
		<h3 class="mb-1 text-base font-bold text-slate-900 dark:text-slate-100">Sync & Backup</h3>
		<p class="text-sm text-slate-600 dark:text-slate-400">Sync settings across devices, transfer databases, and restore backups.</p>
	</div>

	<div class="mb-4 inline-flex max-w-full flex-wrap gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-900" role="tablist" aria-label="Sync options">
		{#each tabs as item (item.id)}
			<button
				type="button"
				role="tab"
				aria-selected={tab === item.id}
				onclick={() => (tab = item.id)}
				class="inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-sm font-semibold transition-colors cursor-pointer
					{tab === item.id
						? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100'
						: 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}"
			>
				<Icon name={item.icon} class="h-3.5 w-3.5" />
				{item.label}
			</button>
		{/each}
	</div>

	{#if tab === 'git'}
		<GitSyncSettings />
	{:else if tab === 'database'}
		<SyncDatabaseSettings />
	{:else}
		<SyncBackups />
	{/if}
</section>

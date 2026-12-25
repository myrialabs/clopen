<script lang="ts">
	import { onMount } from 'svelte';
	import { dev } from '$frontend/app-environment';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { formatBytes } from '$frontend/stores/features/storage.svelte';
	import { debug } from '$shared/utils/logger';
	import ws from '$frontend/utils/ws';

	interface DatabaseBackupSummary {
		id: string;
		createdAt: number;
		sizeBytes: number;
		source: 'production-clone' | 'production-sync' | 'backup-restore' | 'database-import';
	}

	let backups = $state<DatabaseBackupSummary[]>([]);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let pending = $state(false);
	let restoring = $state(false);
	let restoreDialogOpen = $state(false);
	let restoreTarget = $state<DatabaseBackupSummary | null>(null);

	onMount(() => {
		void refresh();
	});

	async function refresh() {
		loading = true;
		error = null;
		try {
			const [items, status] = await Promise.all([
				ws.http('system:sync-backups', {}),
				ws.http('system:sync-status', {})
			]);
			backups = items;
			pending = status.pending;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Could not load backups.';
			debug.error('settings', 'Could not load sync backups:', cause);
		} finally {
			loading = false;
		}
	}

	function labelFor(backup: DatabaseBackupSummary): string {
		if (backup.source === 'database-import') return 'Before database import';
		return backup.source === 'production-clone' || backup.source === 'production-sync'
			? dev ? 'Before production-to-dev clone' : 'Before database replacement'
			: 'Before backup restore';
	}

	function createdAtLabel(timestamp: number): string {
		const date = new Date(timestamp);
		return Number.isNaN(date.getTime()) ? 'Unknown date' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
	}

	async function restoreBackup() {
		const target = restoreTarget;
		if (!target || pending) return;
		restoring = true;
		try {
			const response = await ws.http('system:sync-restore-backup', { id: target.id });
			pending = response.staged;
			restoreTarget = null;
			restoreDialogOpen = false;
			if (response.restarting) {
				localStorage.clear();
				sessionStorage.clear();
				addNotification({
					type: 'info',
					title: 'Restoring backup',
				message: 'Clopen is restarting with the selected backup.',
					duration: 4000
				});
				setTimeout(() => window.location.reload(), 1800);
			} else {
				addNotification({
					type: 'success',
					title: 'Backup ready',
				message: 'Restart Clopen, then reload this page to restore it.',
					duration: 6000
				});
			}
		} catch (cause) {
			debug.error('settings', 'Could not restore sync backup:', cause);
			addNotification({
				type: 'error',
				title: 'Backup restore failed',
				message: cause instanceof Error ? cause.message : 'Could not stage this backup.',
				duration: 6000
			});
		} finally {
			restoring = false;
		}
	}
</script>

<section class="py-1">
	<div class="flex items-start justify-between gap-3 mb-4">
		<div class="min-w-0">
			<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1">Backups</h3>
			<p class="text-sm text-slate-600 dark:text-slate-400">{dev ? 'Backups saved on this device before database imports, restores, and production-to-dev clones.' : 'Backups saved on this device before database imports and restores.'}</p>
		</div>
		<button
			type="button"
			onclick={() => void refresh()}
			disabled={loading}
			class="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 enabled:hover:border-violet-500/40 enabled:hover:text-violet-600 dark:enabled:hover:text-violet-400 transition-colors cursor-pointer disabled:opacity-50"
		>
			<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5 {loading ? 'animate-spin' : ''}" />
			Refresh
		</button>
	</div>

	{#if pending}
		<div class="mb-3 rounded-lg border border-violet-500/25 bg-violet-500/5 px-3 py-2.5 text-sm text-violet-700 dark:text-violet-300">
		A database change is waiting for restart. Restart Clopen, then reload this page before restoring another backup.
		</div>
	{/if}

	{#if loading}
		<div role="status" class="rounded-xl border border-slate-200 bg-white px-4 py-8 text-center text-sm text-slate-500 dark:border-slate-700/60 dark:bg-slate-800/40 dark:text-slate-400"><Icon name="lucide:loader-circle" class="mr-2 inline h-4 w-4 animate-spin" />Loading backups</div>
	{:else if error}
		<div class="rounded-lg border border-red-500/25 bg-red-500/5 px-3 py-3 text-sm text-red-600 dark:text-red-400">
			<p>{error}</p>
			<button type="button" class="mt-2 text-xs font-semibold underline underline-offset-4 cursor-pointer" onclick={() => void refresh()}>
				Try again
			</button>
		</div>
	{:else if backups.length === 0}
		<div class="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 px-4 py-7 text-center">
			<Icon name="lucide:archive" class="mx-auto mb-2 w-5 h-5 text-slate-400" />
			<p class="text-sm font-medium text-slate-700 dark:text-slate-300">No backups yet</p>
			<p class="mt-1 text-xs text-slate-500 dark:text-slate-400">{dev ? 'Clopen saves a backup before each database import, restore, or production-to-dev clone.' : 'Clopen saves a backup before each database import or restore.'}</p>
		</div>
	{:else}
		<div class="divide-y divide-slate-200 dark:divide-slate-700/60 rounded-xl border border-slate-200 dark:border-slate-700/60 overflow-hidden">
			{#each backups as backup (backup.id)}
				<div class="flex items-center gap-3 px-3.5 py-3 bg-white dark:bg-slate-800/50">
					<div class="flex items-center justify-center w-8 h-8 shrink-0 rounded-lg bg-slate-100 dark:bg-slate-700/60 text-slate-500 dark:text-slate-300">
						<Icon name={backup.source === 'backup-restore' ? 'lucide:archive-restore' : 'lucide:database'} class="w-4 h-4" />
					</div>
					<div class="min-w-0 flex-1">
						<p class="truncate text-[13px] font-semibold text-slate-900 dark:text-slate-100">{labelFor(backup)}</p>
						<p class="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
							{createdAtLabel(backup.createdAt)} <span aria-hidden="true">·</span> {formatBytes(backup.sizeBytes)}
						</p>
					</div>
					<button
						type="button"
						disabled={pending || restoring}
						onclick={() => {
							restoreTarget = backup;
							restoreDialogOpen = true;
						}}
						class="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 enabled:hover:border-violet-500/40 enabled:hover:text-violet-600 dark:enabled:hover:text-violet-300 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
					>
						<Icon name="lucide:rotate-ccw" class="w-3.5 h-3.5" />
						Restore
					</button>
				</div>
			{/each}
		</div>
	{/if}
</section>

<Dialog
	bind:isOpen={restoreDialogOpen}
	onClose={() => {
		restoreDialogOpen = false;
		restoreTarget = null;
	}}
	title="Restore backup"
	type="warning"
	message={restoreTarget
			? `${labelFor(restoreTarget)} will replace the current database and key. Current data will be backed up first. This backup may contain production credentials.`
		: ''}
	confirmText={restoring ? 'Preparing restore…' : 'Restore backup'}
	cancelText="Cancel"
	confirmDisabled={restoring || pending}
	onConfirm={() => void restoreBackup()}
/>

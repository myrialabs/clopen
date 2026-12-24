<script lang="ts">
	import { dev } from '$frontend/app-environment';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import ShareLinkCard from '$frontend/components/common/share/ShareLinkCard.svelte';
	import {
		DATABASE_BACKUP_MAGIC,
		DATABASE_BACKUP_MAX_HEADER_BYTES,
		MAX_DATABASE_BACKUP_BYTES,
		parseDatabaseBackupManifest,
		type DatabaseBackupManifest
	} from '$shared/utils/database-backup-format';
	import { authStore } from '$frontend/stores/features/auth.svelte';
import {
	FILE_SHARE_EXPIRY_CHOICES,
	fileSharesStore,
	type FileShare,
	type FileShareDefaults
} from '$frontend/stores/features/file-shares.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import { debug } from '$shared/utils/logger';
	import ws from '$frontend/utils/ws';

	let pending = $state(false);
	let exporting = $state(false);
	let importing = $state(false);
	let previewingImport = $state(false);
	let cloningProduction = $state(false);
	let shareLoading = $state(false);
	let shareError = $state<string | null>(null);
	let shareOptions = $state<FileShareDefaults>({ ...fileSharesStore.defaults });
	let showShareOptions = $state(false);
	let revokingBackupShare = $state(false);
	let exportDialogOpen = $state(false);
	let importDialogOpen = $state(false);
	let productionDialogOpen = $state(false);
	let shareDialogOpen = $state(false);
	let selectedFile = $state<File | null>(null);
	let backupPreview = $state<DatabaseBackupManifest | null>(null);
	type DatabaseBackupShare = Pick<Awaited<ReturnType<typeof fileSharesStore.createDatabaseBackupShare>>, 'id' | 'url' | 'fileName' | 'oneTime' | 'expiresAt'>;
	let databaseBackupShare = $state<DatabaseBackupShare | null>(null);
	let fileInput = $state<HTMLInputElement>();

	$effect(() => { void refreshPending(); });

	async function refreshPending() {
		try {
			pending = (await ws.http('system:sync-status', {})).pending;
		} catch (error) {
			debug.warn('settings', 'Could not read database status:', error);
		}
	}

	function authHeaders(): Record<string, string> {
		if (!authStore.sessionToken) throw new Error('Sign in again before transferring a database backup.');
		return { Authorization: 'Bearer ' + authStore.sessionToken };
	}

	function chooseExport() {
		exportDialogOpen = true;
	}

	function chooseImport() {
		fileInput?.click();
	}

	async function onImportFile(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0] ?? null;
		input.value = '';
		if (!file) return;
		selectedFile = null;
		backupPreview = null;
		if (file.size > MAX_DATABASE_BACKUP_BYTES) {
			addNotification({ type: 'error', title: 'Backup too large', message: 'Database backups can be up to 512 MiB.', duration: 6000 });
			return;
		}
		previewingImport = true;
		try {
			const headerSize = DATABASE_BACKUP_MAGIC.length + 4 + DATABASE_BACKUP_MAX_HEADER_BYTES;
			const header = new Uint8Array(await file.slice(0, headerSize).arrayBuffer());
			backupPreview = parseDatabaseBackupManifest(header, file.size).manifest;
			selectedFile = file;
		} catch (error) {
			addNotification({ type: 'error', title: 'Backup preview failed', message: error instanceof Error ? error.message : 'Could not read this Clopen backup.', duration: 6000 });
		} finally {
			previewingImport = false;
		}
	}

	function formatMib(bytes: number): string {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	}

	function reviewImport() {
		if (!selectedFile || !backupPreview || importing || pending) return;
		importDialogOpen = true;
	}

	async function chooseShareBackup() {
		if (shareLoading || pending || importing) return;
		shareDialogOpen = true;
		shareLoading = true;
		shareError = null;
		databaseBackupShare = null;
		showShareOptions = false;
		try {
			shareOptions = { ...(await fileSharesStore.loadDefaults()) };
			await fileSharesStore.load();
			const existingShare = fileSharesStore.shares.find((share) =>
				share.relativePath.includes('/.database-backup-shares/') &&
					share.fileName.startsWith('clopen-backup-') && share.fileName.endsWith('.clopen-backup') && !share.consumedAt
			);
			if (existingShare) {
				const url = fileSharesStore.shareURL(existingShare.id);
				if (!url) {
					shareError = 'An active backup link was created in another session. Open that session or wait for it to expire before creating another.';
					return;
				}
				databaseBackupShare = {
					id: existingShare.id,
					url,
					fileName: existingShare.fileName,
					oneTime: existingShare.oneTime,
					expiresAt: existingShare.expiresAt
				};
				shareOptions = shareOptionsFor(existingShare);
				return;
			}
			databaseBackupShare = await fileSharesStore.createDatabaseBackupShare(shareOptions);
		} catch (error) {
			debug.error('settings', 'Database backup share setup failed:', error);
			shareError = error instanceof Error ? error.message : 'Could not create a backup link.';
		} finally {
			shareLoading = false;
		}
	}

	function shareOptionsFor(share: FileShare): FileShareDefaults {
		if (!share.expiresAt) return { oneTime: share.oneTime, expiresInMinutes: null };
		const duration = Math.round((Date.parse(share.expiresAt) - Date.parse(share.createdAt)) / 60000);
		const expiry = FILE_SHARE_EXPIRY_CHOICES.find((choice) => choice.value === duration)?.value
			?? fileSharesStore.defaults.expiresInMinutes;
		return { oneTime: share.oneTime, expiresInMinutes: expiry };
	}

	async function applyShareOptions(next: Partial<FileShareDefaults>) {
		const previousShare = databaseBackupShare;
		if (!previousShare || shareLoading || pending || importing) return;
		const previousOptions = shareOptions;
		const nextOptions = { ...previousOptions, ...next };
		if (nextOptions.oneTime === previousOptions.oneTime && nextOptions.expiresInMinutes === previousOptions.expiresInMinutes) return;
		shareOptions = nextOptions;
		shareLoading = true;
		shareError = null;
		try {
			databaseBackupShare = await fileSharesStore.createDatabaseBackupShare(nextOptions);
			await fileSharesStore.revoke(previousShare.id).catch((error) => {
				debug.warn('settings', 'Could not revoke the previous database backup link:', error);
			});
		} catch (error) {
			debug.error('settings', 'Database backup share options update failed:', error);
			shareOptions = previousOptions;
			shareError = error instanceof Error ? error.message : 'Could not update the backup link.';
		} finally {
			shareLoading = false;
		}
	}

	async function copyDatabaseBackupShare() {
		if (!databaseBackupShare) return;
		const copied = await copyText(databaseBackupShare.url);
		addNotification({
			type: copied ? 'success' : 'error',
			title: copied ? 'Link copied' : 'Copy failed',
			message: copied ? 'Share link copied to clipboard.' : 'Could not copy the share link.',
			duration: 4000
		});
	}

	async function revokeDatabaseBackupShare() {
		const share = databaseBackupShare;
		if (!share) return;
		revokingBackupShare = true;
		try {
			await fileSharesStore.revoke(share.id);
			databaseBackupShare = null;
			shareDialogOpen = false;
			addNotification({ type: 'success', title: 'Link revoked', message: 'The backup link no longer works.', duration: 4000 });
		} catch (error) {
			debug.error('settings', 'Database backup share revoke failed:', error);
			addNotification({ type: 'error', title: 'Revoke failed', message: error instanceof Error ? error.message : 'Could not revoke the backup link.', duration: 6000 });
		} finally {
			revokingBackupShare = false;
		}
	}

	function shareExpiryLabel(expiresAt: string | null): string {
		if (!expiresAt) return 'until revoked';
		const date = new Date(expiresAt);
		return Number.isNaN(date.getTime()) ? 'soon' : date.toLocaleString();
	}

	function shareLifetimeLabel(share: DatabaseBackupShare): string {
		const access = share.oneTime ? 'Opens once' : 'Reusable';
		if (!share.expiresAt) return share.oneTime ? access : `${access} · until revoked`;
		return `${access} · expires ${shareExpiryLabel(share.expiresAt)}`;
	}

	async function exportDatabase() {
		exportDialogOpen = false;
		exporting = true;
		try {
			const response = await fetch('/api/sync/database/export', { headers: authHeaders(), cache: 'no-store' });
			if (!response.ok) throw new Error(await response.text());
			const blob = await response.blob();
			const name = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? 'clopen-backup.clopen-backup';
			const url = URL.createObjectURL(blob);
			const link = document.createElement('a');
			link.href = url;
			link.download = name;
			document.body.appendChild(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			addNotification({ type: 'success', title: 'Backup exported', message: name, duration: 5000 });
		} catch (error) {
			debug.error('settings', 'Database backup export failed:', error);
			addNotification({ type: 'error', title: 'Export failed', message: error instanceof Error ? error.message : 'Could not export database backup.', duration: 7000 });
		} finally {
			exporting = false;
		}
	}

	async function importDatabase() {
		if (!selectedFile || !backupPreview) return;
		importDialogOpen = false;
		importing = true;
		try {
			const response = await fetch('/api/sync/database/import', {
				method: 'POST',
				headers: { ...authHeaders(), 'Content-Type': 'application/vnd.clopen.database-backup' },
				body: selectedFile
			});
			if (!response.ok) throw new Error(await response.text());
			const result = await response.json() as { staged: boolean; restarting: boolean };
			pending = result.staged;
			selectedFile = null;
			backupPreview = null;
			if (result.restarting) {
				localStorage.clear();
				sessionStorage.clear();
				addNotification({ type: 'info', title: 'Import staged', message: 'Clopen is restarting with the backup.', duration: 5000 });
				setTimeout(() => window.location.reload(), 1800);
			} else {
				addNotification({ type: 'success', title: 'Import ready', message: 'Restart Clopen, then reload this page to apply the backup.', duration: 7000 });
			}
		} catch (error) {
			debug.error('settings', 'Database backup import failed:', error);
			addNotification({ type: 'error', title: 'Import failed', message: error instanceof Error ? error.message : 'Could not import database backup.', duration: 7000 });
		} finally {
			importing = false;
		}
	}

	function chooseProductionClone() {
		productionDialogOpen = true;
	}

	async function cloneProductionIntoDev() {
		productionDialogOpen = false;
		cloningProduction = true;
		try {
			const result = await ws.http('system:dev-clone-production', {});
			pending = result.staged;
			if (result.restarting) {
				localStorage.clear();
				sessionStorage.clear();
				addNotification({ type: 'info', title: 'Dev clone staged', message: 'Dev is restarting with production data.', duration: 5000 });
				setTimeout(() => window.location.reload(), 1800);
			} else {
			addNotification({ type: 'success', title: 'Dev clone ready', message: 'Restart Clopen, then reload this page.', duration: 7000 });
			}
		} catch (error) {
			debug.error('settings', 'Production-to-dev clone failed:', error);
			addNotification({ type: 'error', title: 'Dev clone failed', message: error instanceof Error ? error.message : 'Could not prepare production data.', duration: 7000 });
		} finally {
			cloningProduction = false;
		}
	}
</script>

<section class="space-y-4 py-1">
	<div>
		<h3 class="mb-1 text-base font-bold text-slate-900 dark:text-slate-100">Database</h3>
		<p class="text-sm text-slate-600 dark:text-slate-400">{dev ? 'Export a backup here, then import it on the other device. Share a backup with a one-time or reusable link. Dev mode can also clone production data.' : 'Export a backup here, then import it on the other device. Share a backup with a one-time or reusable link.'}</p>
	</div>

	{#if pending}
		<div class="rounded-lg border border-violet-500/25 bg-violet-500/5 px-3 py-2.5 text-sm text-violet-700 dark:text-violet-300">A database change is staged. Restart Clopen to apply it.</div>
	{/if}

	<div class="rounded-xl border border-slate-200 bg-white dark:border-slate-700/60 dark:bg-slate-800/40">
		<div class="flex items-start gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-700/60">
			<div class="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-500/10 text-violet-500"><Icon name="lucide:database" class="h-4 w-4" /></div>
			<div class="min-w-0 flex-1">
				<h4 class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">Full database backup</h4>
			</div>
		</div>
		<div class="flex flex-wrap justify-end gap-2 px-4 py-3">
			<input bind:this={fileInput} type="file" accept=".clopen-backup,application/vnd.clopen.database-backup" class="hidden" onchange={onImportFile} />
			<button type="button" onclick={chooseImport} disabled={importing || previewingImport || pending} class="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 enabled:hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:enabled:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
				<Icon name={importing || previewingImport ? 'lucide:loader-circle' : 'lucide:upload'} class="h-3.5 w-3.5 {importing || previewingImport ? 'animate-spin' : ''}" />Import backup
			</button>
			<button type="button" onclick={chooseExport} disabled={exporting || pending} class="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-xs font-semibold text-white enabled:hover:bg-violet-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
				<Icon name={exporting ? 'lucide:loader-circle' : 'lucide:download'} class="h-3.5 w-3.5 {exporting ? 'animate-spin' : ''}" />Export backup
			</button>
			<button type="button" onclick={chooseShareBackup} disabled={shareLoading || pending || importing} class="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 px-3 py-2 text-xs font-semibold text-violet-700 enabled:hover:bg-violet-500/10 dark:text-violet-300 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
				<Icon name="lucide:share-2" class="h-3.5 w-3.5" />Share backup
			</button>
		</div>
	</div>

	{#if previewingImport}
		<div role="status" class="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600 dark:border-slate-700/60 dark:bg-slate-800/40 dark:text-slate-300">
			Reading backup details…
		</div>
	{:else if selectedFile && backupPreview}
		<div class="rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-700/60 dark:bg-slate-800/40">
			<div class="flex items-start gap-3">
				<div class="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-500/10 text-violet-500"><Icon name="lucide:archive" class="h-4 w-4" /></div>
				<div class="min-w-0 flex-1">
					<h4 class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">Selected backup</h4>
					<p class="mt-0.5 truncate text-sm text-slate-700 dark:text-slate-300" title={selectedFile.name}>{selectedFile.name}</p>
					<p class="mt-1 text-xs text-slate-500 dark:text-slate-400">{formatMib(selectedFile.size)} · Exported {new Date(backupPreview.createdAt).toLocaleString()}</p>
					<p class="mt-1 text-xs text-slate-500 dark:text-slate-400">app.db {formatMib(backupPreview.databaseBytes)} · secret.key included</p>
				</div>
			</div>
			<p class="mt-3 text-xs leading-relaxed text-slate-600 dark:text-slate-400">Clopen checks the backup checksum and database integrity before staging. It saves current data to Backups first.</p>
			<div class="mt-3 flex flex-wrap justify-end gap-2">
				<button type="button" onclick={chooseImport} disabled={importing || pending} class="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 enabled:hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:enabled:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">Choose another file</button>
				<button type="button" onclick={reviewImport} disabled={importing || pending} class="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white enabled:hover:bg-violet-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">Continue to import</button>
			</div>
		</div>
	{/if}

	{#if dev}
		<div class="rounded-xl border border-slate-200 bg-white dark:border-slate-700/60 dark:bg-slate-800/40">
			<div class="flex items-start gap-3 px-4 py-3">
				<div class="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-500/10 text-violet-500"><Icon name="lucide:refresh-cw" class="h-4 w-4" /></div>
				<div class="min-w-0 flex-1">
					<h4 class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">Clone production into dev</h4>
					{#if pending}<p class="mt-0.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">A database update is staged. Restart Clopen, then reload this page.</p>{/if}
				</div>
				<button type="button" onclick={chooseProductionClone} disabled={cloningProduction || pending} class="shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 px-3 py-1.5 text-xs font-semibold text-violet-700 enabled:hover:bg-violet-500/10 dark:text-violet-300 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
					{#if cloningProduction}<Icon name="lucide:loader-circle" class="h-3.5 w-3.5 animate-spin" />Preparing{:else if pending}Restart needed{:else}Clone from production{/if}
				</button>
			</div>
		</div>
	{/if}

	<div class="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3.5 py-3 text-xs leading-relaxed text-amber-800 dark:text-amber-300">A backup contains all Clopen data and the key that decrypts stored credentials. Anyone with the file may read that data. Keep it private.</div>
</section>

<Dialog
	bind:isOpen={exportDialogOpen}
	onClose={() => (exportDialogOpen = false)}
	title="Export full database"
	type="warning"
	message="The backup contains all database records and secret.key. Keep the file private."
	confirmText="Export backup"
	cancelText="Cancel"
	confirmDisabled={exporting || pending}
	onConfirm={() => void exportDatabase()}
/>

<Dialog
	bind:isOpen={importDialogOpen}
	onClose={() => (importDialogOpen = false)}
	title="Import full database"
	type="warning"
	message={selectedFile ? 'The backup replaces the current database and key. Clopen saves current data to Backups first. The backup may include chats and credentials.' : ''}
	confirmText={importing ? 'Preparing import…' : 'Import backup'}
	cancelText="Cancel"
	confirmDisabled={importing || pending || !selectedFile || !backupPreview}
	onConfirm={() => void importDatabase()}
/>

	<Modal
		isOpen={shareDialogOpen}
		onClose={() => (shareDialogOpen = false)}
		title="Share database backup"
		size="md"
	>
		<div class="space-y-3">
			{#if shareLoading}
				<div class="flex flex-col items-center gap-3 py-8" role="status" aria-label="Preparing share link">
					<Icon name="lucide:loader-circle" class="h-7 w-7 animate-spin text-violet-500" />
					<p class="text-sm text-slate-500 dark:text-slate-400">Preparing share link…</p>
				</div>
			{:else if !databaseBackupShare}
				<div class="flex flex-col items-center gap-3 py-6 text-center" role="alert">
					<Icon name="lucide:circle-alert" class="h-8 w-8 text-red-500" />
					<p class="text-sm text-slate-600 dark:text-slate-300">{shareError ?? 'Could not create a backup link.'}</p>
					<button type="button" onclick={() => void chooseShareBackup()} class="rounded-md bg-violet-600 px-4 py-1.5 text-sm font-medium text-white enabled:hover:bg-violet-700 cursor-pointer">Try again</button>
				</div>
			{:else}
				{@const backupShare = databaseBackupShare}
				{#if shareError}<div class="rounded-lg border border-red-500/25 bg-red-500/5 px-3 py-2 text-xs text-red-600 dark:text-red-400" role="alert">{shareError}</div>{/if}
				<div class="flex min-w-0 items-center gap-2">
					<Icon name="lucide:file-archive" class="h-4 w-4 shrink-0 text-slate-400" />
					<p class="min-w-0 truncate text-sm font-medium text-slate-800 dark:text-slate-200" title={backupShare.fileName}>{backupShare.fileName}</p>
				</div>
				<ShareLinkCard
					url={backupShare.url}
					qr="always"
					onCopied={(ok) => !ok && addNotification({ type: 'error', title: 'Copy failed', message: 'Could not copy the share link.', duration: 4000 })}
				>
					{#snippet meta()}
						<Icon name="lucide:timer" class="h-3 w-3 shrink-0" />
						<span>{shareLifetimeLabel(backupShare)}</span>
					{/snippet}
				</ShareLinkCard>
				<p class="text-xs leading-relaxed text-amber-700 dark:text-amber-300">{shareOptions.oneTime ? 'Anyone with this link can download all Clopen data and its key once.' : `Anyone with this link can download all Clopen data and its key repeatedly ${shareOptions.expiresInMinutes === null ? 'until you revoke it.' : 'until it expires.'}`}</p>
				<div class="grid grid-cols-[1fr_auto] gap-2">
					<button type="button" onclick={() => void copyDatabaseBackupShare()} disabled={shareLoading} class="flex items-center justify-center gap-2 rounded-lg bg-violet-600 px-3 py-2 text-sm font-medium text-white enabled:hover:bg-violet-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50">
						<Icon name="lucide:copy" class="h-4 w-4" />Copy link
					</button>
					<button type="button" onclick={() => void revokeDatabaseBackupShare()} disabled={revokingBackupShare || shareLoading} class="flex items-center justify-center gap-2 rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 enabled:hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:enabled:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50">
						<Icon name={revokingBackupShare ? 'lucide:loader-circle' : 'lucide:link-2-off'} class="h-4 w-4 {revokingBackupShare ? 'animate-spin' : ''}" />{revokingBackupShare ? 'Revoking…' : 'Revoke'}
					</button>
				</div>
				<div class="rounded-lg border border-slate-200 dark:border-slate-700">
					<button type="button" onclick={() => (showShareOptions = !showShareOptions)} aria-expanded={showShareOptions} class="flex w-full items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-500 transition-colors enabled:hover:text-slate-700 dark:text-slate-400 dark:enabled:hover:text-slate-300 cursor-pointer">
						<Icon name={showShareOptions ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="h-3.5 w-3.5" />Link options
					</button>
					{#if showShareOptions}
						<div class="space-y-3 border-t border-slate-200 px-3 pb-3 pt-3 dark:border-slate-700">
							<div class="space-y-1.5">
								<div class="text-2xs font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">Access</div>
								<div class="grid grid-cols-2 gap-1.5">
									{#each [{ value: true, label: 'Open once' }, { value: false, label: 'Reusable' }] as choice}
										<button type="button" onclick={() => void applyShareOptions({ oneTime: choice.value })} disabled={shareLoading || pending || importing} class="rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 {shareOptions.oneTime === choice.value ? 'border-violet-500 bg-violet-500/10 text-violet-600 dark:text-violet-400' : 'border-slate-200 text-slate-600 enabled:hover:bg-slate-100 dark:border-slate-700 dark:text-slate-400 dark:enabled:hover:bg-slate-800'}">{choice.label}</button>
									{/each}
								</div>
							</div>
							<div class="space-y-1.5">
								<div class="text-2xs font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500">Expires</div>
								<div class="flex flex-wrap gap-1.5">
									{#each FILE_SHARE_EXPIRY_CHOICES as choice}
										<button type="button" onclick={() => void applyShareOptions({ expiresInMinutes: choice.value })} disabled={shareLoading || pending || importing} class="rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 {shareOptions.expiresInMinutes === choice.value ? 'border-violet-500 bg-violet-500/10 text-violet-600 dark:text-violet-400' : 'border-slate-200 text-slate-600 enabled:hover:bg-slate-100 dark:border-slate-700 dark:text-slate-400 dark:enabled:hover:bg-slate-800'}">{choice.label}</button>
									{/each}
								</div>
							</div>
							{#if !shareOptions.oneTime && shareOptions.expiresInMinutes === null}
								<div class="flex items-start gap-2 rounded-md border border-amber-500/20 bg-amber-500/10 p-2 text-2xs text-amber-700 dark:text-amber-300"><Icon name="lucide:triangle-alert" class="mt-px h-3.5 w-3.5 shrink-0" /><span>Anyone with this link can download the full database until you revoke it.</span></div>
							{/if}
							<button type="button" onclick={() => void fileSharesStore.saveDefaults(shareOptions)} disabled={shareLoading} class="text-2xs font-medium text-slate-500 enabled:hover:text-slate-700 dark:text-slate-400 dark:enabled:hover:text-slate-300 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50">Save as my default</button>
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</Modal>

{#if dev}
	<Dialog
		bind:isOpen={productionDialogOpen}
		onClose={() => (productionDialogOpen = false)}
		title="Clone production data into dev"
		type="warning"
		message="A snapshot of local production data and its key will replace dev data. Current dev data will be saved to Backups first. Production credentials will be available in dev."
		confirmText={cloningProduction ? 'Preparing clone…' : 'Clone to dev'}
		cancelText="Cancel"
		confirmDisabled={cloningProduction || pending}
		onConfirm={() => void cloneProductionIntoDev()}
	/>
{/if}

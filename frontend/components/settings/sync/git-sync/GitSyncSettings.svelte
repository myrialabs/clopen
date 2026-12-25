<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { debug } from '$shared/utils/logger';
	import type { GitSyncScope } from '$shared/types/git-sync';
	import ws from '$frontend/utils/ws';

	interface GitSyncStatus {
		scope: GitSyncScope;
		configured: boolean;
		initialSync: boolean;
		needsImport: boolean;
		gitOperation: string | null;
		remoteHasConfig: boolean;
		localHasConfig: boolean;
		remoteUrl: string | null;
		branch: string | null;
		pushPending: boolean;
		branches: string[];
		remoteFiles: string[];
		ahead: number;
		behind: number;
		changes: Array<{ path: string; status: string }>;
		hasUncommitted: boolean;
		outOfScopeChanges: number;
		lastCommitHash: string | null;
		lastCommitMessage: string | null;
		skippedSensitive: number;
	}
	interface ActionResult { message: string; status: GitSyncStatus; backupDir?: string }

	let status = $state<GitSyncStatus | null>(null);
	const hasLocalConfigToPublish = $derived(!!status && status.localHasConfig && !status.remoteHasConfig);
	const pushOnly = $derived(!!status && !!status.remoteUrl && !status.needsImport && status.changes.length === 0 && status.behind === 0 && (status.pushPending || status.ahead > 0 || hasLocalConfigToPublish));
	const hasCommitWork = $derived(!!status && (status.changes.length > 0 || status.ahead > 0 || status.pushPending || hasLocalConfigToPublish));
	let scope = $state<GitSyncScope>('root');
	let scopeSelectValue = $state<GitSyncScope>('root');
	const commitMessageDefaults: Record<GitSyncScope, { initial: string; update: string }> = {
		root: { initial: 'chore(sync): initialize portable config', update: 'chore(sync): update portable config' },
		skills: { initial: 'chore(sync): initialize global skills', update: 'chore(sync): update global skills' }
	};
	const defaultCommitMessage = $derived.by(() => {
		const messages = commitMessageDefaults[status?.scope ?? scope];
		return status?.lastCommitHash ? messages.update : messages.initial;
	});
	let commitMessage = $state(commitMessageDefaults.root.initial);
	let commitMessageEdited = $state(false);
	let commitMessageScope = $state<GitSyncScope>('root');
	$effect(() => {
		if (!status) return;
		if (commitMessageScope !== status.scope) {
			commitMessageScope = status.scope;
			commitMessageEdited = false;
		}
		if (!commitMessageEdited) commitMessage = status.lastCommitHash && !hasLocalConfigToPublish ? '' : defaultCommitMessage;
	});
	let scopeChangeDialogOpen = $state(false);
	let scopeChangeTarget = $state<GitSyncScope | null>(null);
	let scopeRemoteUrl = $state('');
	let showRemoteForm = $state(false);
	let loading = $state(true);
	let busy = $state(false);
	let discardingChanges = $state(false);
	let pullingRemote = $state(false);
	let publishingDevice = $state(false);
	let committingAndPushing = $state(false);
	let pushingOnly = $state(false);
	let syncingBothWays = $state(false);
	const commitPushLabel = $derived(committingAndPushing ? pushingOnly ? 'Pushing…' : 'Publishing…' : pushOnly ? 'Push' : 'Commit and push');
	let syncDialogOpen = $state(false);
	let syncExpectedChanges = $state(0);
	let syncHadWorkAtStart = $state(false);
	let syncStartingCommitHash = $state<string | null>(null);
	let fetchingBranches = $state(false);
	let error = $state<string | null>(null);
	let remoteUrl = $state('');
	let branchDraft = $state('main');
	let dryRun = $state(false);
	let remotePullDialog = $state(false);
	let discardDialogOpen = $state(false);
	let refreshTimer: ReturnType<typeof setTimeout> | null = null;
	const scopeOptions: Array<{ id: GitSyncScope; label: string }> = [
		{ id: 'root', label: 'root' },
		{ id: 'skills', label: 'skills' }
	];

	function gitSyncErrorMessage(cause: unknown, fallback: string): string {
		const message = cause instanceof Error ? cause.message : fallback;
		return message.replace(/^git fetch failed:\s*(?:ERROR: Repository not found\.\s*)?(?:fatal:\s*)?/i, '').trim() || fallback;
	}

	onMount(() => {
		const unsubscribe = ws.on('git-sync:changed', () => {
			if (refreshTimer) clearTimeout(refreshTimer);
			refreshTimer = setTimeout(() => {
				refreshTimer = null;
				void refreshRealtimeStatus();
			}, 150);
		});
		void refresh();
		return () => {
			unsubscribe();
			if (refreshTimer) clearTimeout(refreshTimer);
		};
	});

	const remoteWebUrl = $derived.by(() => {
		const value = status?.remoteUrl;
		if (!value) return null;
		if (/^https:\/\//i.test(value)) return value;
		const match = value.match(/^(?:ssh:\/\/)?git@([^/:]+)[:/]([^#?]+)$/);
		return match ? 'https://' + match[1] + '/' + match[2].replace(/\.git$/, '') : null;
	});
	const remoteLabel = $derived(remoteWebUrl?.replace(/^https:\/\/[^/]+\//, '').replace(/\.git$/, '') ?? 'the remote');
	const syncPreviewMessage = $derived.by(() => {
		const steps = [
			...(syncExpectedChanges > 0 ? [`Commit ${syncExpectedChanges} changed files`] : []),
			'Pull and merge any new remote commits',
			`Apply the ${scope === 'root' ? 'Root' : 'Skills'} scope on this device`,
			`Push the merged result to ${remoteLabel}`
		];
		const commitMessageLine = syncExpectedChanges > 0 ? `\nCommit message: ${commitMessage.trim()}` : '';
		return `This will:\n${steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}${commitMessageLine}\n\nIf files conflict, nothing is pushed. Resolve each conflict, apply the result, then sync again.`;
	});

	async function refresh(fetchRemote = true, showLoading = true) {
		if (showLoading) loading = true;
		error = null;
		try {
			status = fetchRemote ? await ws.http('git-sync:refresh', {}) : await ws.http('git-sync:status', {});
			scope = status.scope;
			scopeSelectValue = status.scope;
			remoteUrl = status.remoteUrl ?? '';
			branchDraft = status.branch ?? 'main';
			if (status.remoteUrl) showRemoteForm = false;
		} catch (cause) {
			error = gitSyncErrorMessage(cause, 'Could not read Git Sync status.');
			debug.error('settings', 'Git Sync status failed:', cause);
		} finally {
			if (showLoading) loading = false;
		}
	}

	async function fetchBranches() {
		if (fetchingBranches || busy || loading || !status?.remoteUrl) return;
		fetchingBranches = true;
		try {
			await refresh(true, false);
		} finally {
			fetchingBranches = false;
		}
	}

	async function refreshRealtimeStatus() {
		try {
			const next = await ws.http('git-sync:status', {});
			status = next;
			scope = next.scope;
			scopeSelectValue = next.scope;
			remoteUrl = next.remoteUrl ?? '';
			branchDraft = next.branch ?? 'main';
			if (next.remoteUrl) showRemoteForm = false;
		} catch (cause) {
			debug.warn('settings', 'Could not refresh Git Sync changes:', cause);
		}
	}

	function openSyncDialog() {
		if (pushOnly) {
			void action('push');
			return;
		}
		syncExpectedChanges = status?.changes.length ?? 0;
		syncHadWorkAtStart = syncExpectedChanges > 0 || (status?.ahead ?? 0) > 0 || (status?.behind ?? 0) > 0 || status?.pushPending === true || hasLocalConfigToPublish;
		syncStartingCommitHash = status?.lastCommitHash ?? null;
		syncDialogOpen = true;
	}

	async function connectRepository() {
		if (!remoteUrl.trim() || !branchDraft.trim() || busy) return;
		busy = true;
		error = null;
		try {
			status = await ws.http('git-sync:connect', { remoteUrl: remoteUrl.trim(), branch: branchDraft.trim() });
			scope = status.scope;
			scopeSelectValue = status.scope;
			showRemoteForm = false;
			addNotification({ type: 'success', title: 'Repository connected', message: status.remoteHasConfig ? 'Choose remote config or publish this device.' : 'Publish this device to start syncing.', duration: 5000 });
		} catch (cause) {
			error = gitSyncErrorMessage(cause, 'Could not connect the repository.');
			debug.error('settings', 'Git Sync connect failed:', cause);
		} finally {
			busy = false;
		}
	}

	async function action(kind: 'publish' | 'pull' | 'sync' | 'commit' | 'commit-push' | 'push' | 'switch' | 'apply-resolved' | 'discard', branch?: string) {
		if (busy || dryRun) return;
		busy = true;
		pullingRemote = kind === 'pull';
		publishingDevice = kind === 'publish';
		committingAndPushing = kind === 'commit-push' || kind === 'push';
		pushingOnly = kind === 'push';
		syncingBothWays = kind === 'sync';
		error = null;
		try {
			let result: ActionResult | null = null;
			if (kind === 'publish') result = await ws.http('git-sync:publish-device', {});
			else if (kind === 'pull') result = await ws.http('git-sync:pull', {});
			else if (kind === 'sync') result = await ws.http('git-sync:sync-both', { message: commitMessage, expectedChanges: syncExpectedChanges });
			else if (kind === 'commit') result = await ws.http('git-sync:commit', { message: commitMessage, push: false });
			else if (kind === 'commit-push') result = await ws.http('git-sync:commit', { message: commitMessage.trim() || defaultCommitMessage, push: true });
			else if (kind === 'push') result = await ws.http('git-sync:push', {});
			else if (kind === 'switch' && branch) result = await ws.http('git-sync:switch-branch', { branch });
			else if (kind === 'apply-resolved') result = await ws.http('git-sync:apply-resolved', {});
			else if (kind === 'discard') result = await ws.http('git-sync:discard-local', {});
			if (!result) return;
			status = result.status;
			scope = result.status.scope;
			scopeSelectValue = result.status.scope;
			remoteUrl = result.status.remoteUrl ?? '';
			branchDraft = result.status.branch ?? 'main';
			const message = result.backupDir ? result.message + ' Local backup: ' + result.backupDir : result.message;
			addNotification({ type: 'success', title: 'Git Sync', message, duration: 7000 });
			if (kind === 'pull' || kind === 'sync' || kind === 'apply-resolved' || kind === 'discard') setTimeout(() => window.location.reload(), 250);
		} catch (cause) {
			let refreshedStatus: GitSyncStatus | null = null;
			if (kind === 'pull' || kind === 'sync' || kind === 'commit-push' || kind === 'push') {
				try {
					refreshedStatus = await ws.http('git-sync:status', {});
					status = refreshedStatus;
					scope = refreshedStatus.scope;
					scopeSelectValue = refreshedStatus.scope;
					remoteUrl = refreshedStatus.remoteUrl ?? '';
					branchDraft = refreshedStatus.branch ?? 'main';
				} catch { /* Keep the operation error visible. */ }
			}
			const upToDate = !!refreshedStatus && refreshedStatus.configured && !refreshedStatus.initialSync && !refreshedStatus.needsImport && !!refreshedStatus.remoteUrl && !refreshedStatus.pushPending && !refreshedStatus.hasUncommitted && refreshedStatus.ahead === 0 && refreshedStatus.behind === 0 && (!refreshedStatus.localHasConfig || refreshedStatus.remoteHasConfig);
			const pushCompleted = (kind === 'commit-push' || kind === 'push') && upToDate;
			const syncCompleted = kind === 'sync' && upToDate && (syncHadWorkAtStart || refreshedStatus?.lastCommitHash !== syncStartingCommitHash);
			if (pushCompleted || syncCompleted) {
				error = null;
				addNotification({ type: 'success', title: 'Git Sync', message: syncCompleted ? 'Sync completed. This device is up to date.' : 'Push completed. This device is up to date.', duration: 5000 });
				return;
			}
			error = gitSyncErrorMessage(cause, 'Git Sync operation failed.');
			debug.error('settings', 'Git Sync action failed:', cause);
			addNotification({ type: 'error', title: 'Git Sync', message: error, duration: 7000 });
		} finally {
			busy = false;
			pullingRemote = false;
			publishingDevice = false;
			committingAndPushing = false;
			pushingOnly = false;
			syncingBothWays = false;
		}
	}

	function chooseScope(next: GitSyncScope) {
		scopeSelectValue = next;
		if (next === scope && status?.configured) return;
		scopeChangeTarget = next;
		scopeRemoteUrl = '';
		scopeChangeDialogOpen = true;
	}

	async function confirmScopeChange() {
		const next = scopeChangeTarget;
		if (!next || busy) return;
		busy = true;
		error = null;
		try {
			status = await ws.http('git-sync:switch-scope', { scope: next, remoteUrl: scopeRemoteUrl.trim() });
			scope = status.scope;
			scopeSelectValue = status.scope;
			remoteUrl = status.remoteUrl ?? '';
			branchDraft = status.branch ?? 'main';
			showRemoteForm = false;
			scopeChangeDialogOpen = false;
			scopeChangeTarget = null;
			addNotification({ type: 'success', title: 'Git scope changed', message: `Git scope is now ${scope === 'root' ? 'Root' : 'Skills'}.`, duration: 5000 });
		} catch (cause) {
			error = gitSyncErrorMessage(cause, 'Could not switch Git scope.');
			debug.error('settings', 'Git scope switch failed:', cause);
		} finally {
			busy = false;
		}
	}

	async function confirmRemotePull() {
		remotePullDialog = false;
		await action('pull');
	}

	async function confirmDiscard() {
		discardDialogOpen = false;
		discardingChanges = true;
		try {
			await action('discard');
		} finally {
			discardingChanges = false;
		}
	}
</script>

{#snippet gitScopeSelect()}
	<div class="mt-4">
		<label for="git-sync-scope" class="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-300">Git scope</label>
		<select id="git-sync-scope" aria-describedby="git-sync-scope-help" value={scopeSelectValue} onchange={(event) => chooseScope(event.currentTarget.value as GitSyncScope)} disabled={busy} class="w-full cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">
			{#each scopeOptions as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
		</select>
		<p id="git-sync-scope-help" class="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">{scopeSelectValue === 'root' ? 'Includes settings, profiles, global skills, and rules.' : 'Includes global skills only.'}</p>
	</div>
{/snippet}

<section class="py-1">
	<div class="mb-4 flex flex-wrap items-start justify-between gap-4">
		<div class="min-w-0">
			<h3 class="mb-1 text-base font-bold text-slate-900 dark:text-slate-100">Git Sync</h3>
			<p class="text-sm text-slate-600 dark:text-slate-400">{scope === 'root' ? 'Root scope syncs settings and profiles, plus global skills and rules.' : 'Skills scope syncs global skills only.'}</p>
		</div>
		{#if status?.configured && !status.initialSync}
			<div class="ml-auto flex max-w-full flex-col items-end gap-1">
				<div class="flex items-center gap-2">
					<button type="button" onclick={() => void action('pull')} aria-label={pullingRemote ? 'Pulling remote changes' : status.behind > 0 ? `Pull ${status.behind} new remote commit${status.behind === 1 ? '' : 's'}` : 'Pull'} aria-busy={pullingRemote} disabled={busy || dryRun || status.needsImport || status.hasUncommitted || !status.remoteUrl} class="inline-flex items-center gap-2 rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-semibold text-slate-700 enabled:hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:enabled:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
						<Icon name={pullingRemote ? 'lucide:loader-circle' : 'lucide:download'} class="h-4 w-4 {pullingRemote ? 'animate-spin' : ''}" />{pullingRemote ? 'Pulling…' : 'Pull'}
						{#if status.behind > 0}<span aria-hidden="true" class="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-violet-500/10 px-1.5 text-[11px] font-bold leading-none text-violet-700 dark:text-violet-300">{status.behind}</span>{/if}
					</button>
					<button type="button" onclick={openSyncDialog} aria-busy={syncingBothWays || committingAndPushing} disabled={busy || dryRun || status.needsImport || !status.remoteUrl || status.outOfScopeChanges > 0 || (status.hasUncommitted && !commitMessage.trim())} class="inline-flex min-w-[8.75rem] items-center justify-center gap-2 rounded-lg bg-violet-600 px-3.5 py-2 text-sm font-semibold text-white enabled:hover:bg-violet-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
						<Icon name={syncingBothWays || committingAndPushing ? 'lucide:loader-circle' : pushOnly ? 'lucide:cloud-upload' : 'lucide:refresh-cw'} class="h-4 w-4 {(syncingBothWays || committingAndPushing) ? 'animate-spin' : ''}" />{syncingBothWays ? 'Syncing…' : committingAndPushing ? pushingOnly ? 'Pushing…' : 'Publishing…' : pushOnly ? 'Push' : 'Sync both ways'}
					</button>
				</div>
			</div>
		{/if}
	</div>

	{#if error}<div class="mb-4 rounded-lg border border-red-500/25 bg-red-500/5 px-3 py-2.5 text-sm text-red-600 dark:text-red-400" role="alert">{error}</div>{/if}
	{#if loading}
		<div class="rounded-xl border border-slate-200 bg-white px-4 py-8 text-center text-sm text-slate-500 dark:border-slate-700/60 dark:bg-slate-800/40 dark:text-slate-400"><Icon name="lucide:loader-circle" class="mr-2 inline h-4 w-4 animate-spin" />Checking Git Sync</div>
	{:else if !status?.configured}
		<div class="rounded-xl border border-slate-200 bg-white p-4 @sm:p-5 dark:border-slate-700/60 dark:bg-slate-800/40">
			<h4 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Connect a repository</h4>
			<p class="mt-1 mb-4 text-xs leading-relaxed text-slate-500 dark:text-slate-400">Use an empty Git repository or one with the selected branch. Git uses this device’s SSH agent or credential helper.</p>
			<form class="grid gap-3 @xl:grid-cols-[minmax(0,1fr)_9rem_auto] @xl:items-end" onsubmit={(event) => { event.preventDefault(); void connectRepository(); }}>
				<label class="block min-w-0"><span class="mb-1.5 block text-xs font-semibold text-slate-600 dark:text-slate-300">Remote URL</span><input bind:value={remoteUrl} placeholder="git@github.com:you/clopen-config.git" autocomplete="url" spellcheck="false" class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-violet-500 focus:outline-none focus:ring-2 focus:ring-violet-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" /></label>
				<label class="block"><span class="mb-1.5 block text-xs font-semibold text-slate-600 dark:text-slate-300">Branch</span><input bind:value={branchDraft} placeholder="main" spellcheck="false" class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-violet-500 focus:outline-none focus:ring-2 focus:ring-violet-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" /></label>
				<button type="submit" disabled={busy || !remoteUrl.trim() || !branchDraft.trim()} class="inline-flex items-center justify-center gap-2 rounded-lg bg-violet-600 px-3.5 py-2 text-sm font-semibold text-white enabled:hover:bg-violet-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
					{#if busy}<Icon name="lucide:loader-circle" class="h-4 w-4 animate-spin" />{:else}<Icon name="lucide:plug" class="h-4 w-4" />{/if}Connect
				</button>
			</form>
			{@render gitScopeSelect()}
		</div>
	{:else if status.needsImport}
		<div class="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 @sm:p-5">
			<h4 class="text-sm font-semibold text-slate-900 dark:text-slate-100">{status.gitOperation ? 'Resolve Git operation' : scope === 'root' ? 'Resolved config ready' : 'Resolved skills ready'}</h4>
			<p class="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
				{status.gitOperation || status.changes.some(file => file.status === 'Conflict')
					? 'Resolve and finish or abort the Git operation in a terminal. Clopen won’t rewrite conflicted files.'
					: `Git operation finished. Apply the resolved ${scope === 'root' ? 'portable config' : 'global skills'} on this device. Clopen saves a local backup first.`}
			</p>
			{#if status.changes.some(file => file.status === 'Conflict')}
				<ul class="mt-2 space-y-1 text-xs font-mono text-amber-800 dark:text-amber-300">
					{#each status.changes.filter(file => file.status === 'Conflict') as file (file.path)}<li class="truncate" title={file.path}>{file.path}</li>{/each}
				</ul>
			{/if}
			{#if !status.gitOperation && !status.changes.some(file => file.status === 'Conflict')}
					<button type="button" onclick={() => void action('apply-resolved')} disabled={busy || dryRun} class="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white enabled:hover:bg-violet-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
					<Icon name="lucide:check" class="h-3.5 w-3.5" />Apply resolved {scope === 'root' ? 'config' : 'skills'}
				</button>
			{/if}
			{@render gitScopeSelect()}
		</div>
	{:else if status.initialSync}
		<div class="rounded-xl border border-violet-500/25 bg-violet-500/5 p-4 @sm:p-5">
			<h4 class="text-sm font-semibold text-slate-900 dark:text-slate-100">{status.remoteHasConfig ? scope === 'root' ? 'Choose which config to use' : 'Choose which skills to use' : 'Publish this device'}</h4>
			<p class="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">{status.remoteHasConfig ? `Pull replaces this device’s ${scope === 'root' ? 'settings, profiles, global skills, and rules' : 'global skills'}. Clopen saves a local backup first.` : 'This repository has no portable config yet. Publish this device to create the first snapshot.'}</p>
			{#if status.remoteHasConfig && status.remoteFiles.length > 0}
				<div class="mt-3 rounded-lg border border-slate-200 bg-white/70 px-3 py-2 dark:border-slate-700/60 dark:bg-slate-900/40">
					<p class="mb-1 text-[11px] font-semibold text-slate-500 dark:text-slate-400">Files in remote snapshot</p>
					<ul class="space-y-0.5 text-xs text-slate-600 dark:text-slate-300">
						{#each status.remoteFiles.slice(0, 6) as path (path)}<li class="truncate font-mono" title={path}>{path}</li>{/each}
					</ul>
					{#if status.remoteFiles.length > 6}<p class="mt-1 text-[11px] text-slate-500 dark:text-slate-400">and {status.remoteFiles.length - 6} more</p>{/if}
				</div>
			{/if}
					{#if status.changes.length > 0}
						<div class="mt-3 overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700/60 dark:bg-slate-900/50">
							<div class="grid grid-cols-[minmax(0,1fr)_5rem] border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] font-semibold text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400"><span>Changed files</span><span class="text-right">Change</span></div>
							<div class="max-h-40 divide-y divide-slate-200 overflow-y-auto dark:divide-slate-700/60">
								{#each status.changes as file (file.path)}
									<div class="grid grid-cols-[minmax(0,1fr)_5rem] items-center gap-3 px-3 py-2 text-xs"><span class="truncate font-mono text-slate-800 dark:text-slate-200" title={file.path}>{file.path}</span><span class="text-right font-medium {file.status === 'Conflict' ? 'text-red-600 dark:text-red-400' : file.status === 'New' ? 'text-emerald-600 dark:text-emerald-400' : file.status === 'Deleted' ? 'text-rose-500' : 'text-amber-600 dark:text-amber-400'}">{file.status}</span></div>
								{/each}
							</div>
						</div>
					{/if}
				{@render gitScopeSelect()}
			<div class="mt-3 flex flex-wrap gap-2">
				{#if status.remoteHasConfig}<button type="button" onclick={() => (remotePullDialog = true)} aria-busy={pullingRemote} disabled={busy || dryRun} class="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white enabled:hover:bg-violet-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"><Icon name={pullingRemote ? 'lucide:loader-circle' : 'lucide:download'} class="h-3.5 w-3.5 {pullingRemote ? 'animate-spin' : ''}" />{pullingRemote ? 'Pulling…' : `Use remote ${scope === 'root' ? 'config' : 'skills'}`}</button>{/if}
				<button type="button" onclick={() => void action('publish')} aria-busy={publishingDevice} disabled={busy || dryRun} class="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/35 px-3 py-1.5 text-xs font-semibold text-violet-700 enabled:hover:bg-violet-500/10 dark:text-violet-300 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"><Icon name={publishingDevice ? 'lucide:loader-circle' : 'lucide:upload'} class="h-3.5 w-3.5 {publishingDevice ? 'animate-spin' : ''}" />{publishingDevice ? 'Publishing…' : 'Publish this device'}</button>
			</div>
		</div>
	{:else}
		{#if status.hasUncommitted}
			<div class="mb-4 flex items-start gap-2.5 rounded-xl bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-300"><Icon name="lucide:triangle-alert" class="mt-0.5 h-4 w-4 shrink-0" /><p>Pull is blocked while there are uncommitted changes. Commit or discard them first.</p></div>
		{/if}
		{#if status.outOfScopeChanges > 0}<div class="mb-4 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">{status.outOfScopeChanges} changed file{status.outOfScopeChanges === 1 ? '' : 's'} outside this Git scope won’t be committed.</div>{/if}
		<div class="grid grid-cols-1 gap-4 @xl:grid-cols-[minmax(0,1.45fr)_minmax(17rem,0.85fr)]">
			<div class="min-w-0">
				<div class="mb-3 flex items-center justify-between gap-3">
					<h4 class="min-w-0 text-sm font-semibold text-slate-900 dark:text-slate-100">Changes on this device <span class="ml-1 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-slate-100 px-1.5 text-[11px] font-semibold leading-none text-slate-500 dark:bg-slate-700 dark:text-slate-300">{status.changes.length}</span></h4>
					{#if status.hasUncommitted}
						<button
							type="button"
							aria-label={discardingChanges ? 'Discarding local changes' : 'Discard local changes'}
							aria-busy={discardingChanges}
							disabled={busy || dryRun || status.needsImport || status.outOfScopeChanges > 0 || !status.localHasConfig}
							onclick={() => (discardDialogOpen = true)}
							class="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-xs font-semibold text-slate-600 transition-colors enabled:hover:bg-slate-100 dark:text-slate-300 dark:enabled:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
						>
							<Icon name={discardingChanges ? 'lucide:loader-circle' : 'lucide:rotate-ccw'} class="h-3.5 w-3.5 {discardingChanges ? 'animate-spin' : ''}" />{discardingChanges ? 'Discarding…' : 'Discard'}
						</button>
					{/if}
				</div>
				<div class="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-700/60 dark:bg-slate-800/40">
					<div class="grid grid-cols-[minmax(0,1fr)_6rem] border-b border-slate-200 bg-slate-50 px-3.5 py-2 text-xs font-semibold text-slate-500 dark:border-slate-700/60 dark:bg-slate-800 dark:text-slate-400"><span>Changed files</span><span class="text-right">Change</span></div>
					{#if status.changes.length === 0}<div class="px-4 py-8 text-center text-sm text-slate-500 dark:text-slate-400">No uncommitted changes.</div>{:else}
						<div class="max-h-80 divide-y divide-slate-200 overflow-y-auto dark:divide-slate-700/60">
						{#each status.changes as file (file.path)}<div class="grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-3 px-3.5 py-2.5 text-xs @sm:text-sm"><span class="truncate font-mono text-slate-800 dark:text-slate-200" title={file.path}>{file.path}</span><span class="text-right font-medium {file.status === 'Conflict' ? 'text-red-600 dark:text-red-400' : file.status === 'New' ? 'text-emerald-600 dark:text-emerald-400' : file.status === 'Deleted' ? 'text-rose-500' : 'text-amber-600 dark:text-amber-400'}">{file.status}</span></div>{/each}
						</div>
					{/if}
				</div>
				<div class="mt-4"><label for="git-sync-commit-message" class="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-300">Commit message</label><input id="git-sync-commit-message" bind:value={commitMessage} oninput={() => (commitMessageEdited = true)} placeholder={defaultCommitMessage} disabled={!hasCommitWork || pushOnly || busy || dryRun || status.needsImport || status.outOfScopeChanges > 0} maxlength="500" class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 disabled:cursor-not-allowed disabled:opacity-50 focus:border-violet-500 focus:outline-none focus:ring-2 focus:ring-violet-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" /></div>
					<div class="mt-3 grid gap-3">
						<label class="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px] font-semibold text-slate-600 dark:text-slate-300 @sm:gap-2 @sm:text-xs {hasCommitWork && !pushOnly ? 'cursor-pointer' : 'cursor-not-allowed opacity-50'}"><input type="checkbox" bind:checked={dryRun} disabled={!hasCommitWork || pushOnly || busy || status.needsImport} class="accent-violet-500" />Dry run</label>
						<div class="flex flex-wrap justify-start gap-2">
							<button type="button" onclick={() => void action('commit')} disabled={busy || dryRun || pushOnly || !hasCommitWork || status.needsImport || status.changes.length === 0 || status.outOfScopeChanges > 0 || !commitMessage.trim()} class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-300 px-2 py-2 text-xs font-semibold text-slate-700 enabled:hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:enabled:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 @sm:gap-1.5 @sm:px-3"><Icon name="lucide:git-commit-horizontal" class="h-3.5 w-3.5" />Commit locally</button>
							<button type="button" onclick={() => void action(pushOnly ? 'push' : 'commit-push')} aria-busy={committingAndPushing} disabled={busy || dryRun || !hasCommitWork || status.needsImport || !status.remoteUrl || status.outOfScopeChanges > 0 || (!pushOnly && !commitMessage.trim())} class="inline-flex min-w-[6.5rem] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg bg-violet-600 px-2 py-2 text-xs font-semibold text-white enabled:hover:bg-violet-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 @sm:gap-1.5 @sm:px-3"><Icon name={committingAndPushing ? 'lucide:loader-circle' : 'lucide:cloud-upload'} class="h-3.5 w-3.5 {committingAndPushing ? 'animate-spin' : ''}" />{commitPushLabel}</button>
						</div>
					</div>
				{#if dryRun}<p class="mt-2 text-right text-xs text-slate-500 dark:text-slate-400">Preview only. Commit, pull and push are paused.</p>{/if}
			</div>
			<aside class="space-y-3">
				<div class="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700/60 dark:bg-slate-800/40">
					<div class="mb-4 flex items-center justify-between gap-3"><h4 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Repository</h4>{#if remoteWebUrl}<a href={remoteWebUrl} target="_blank" rel="noreferrer" class="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-600 hover:underline underline-offset-4 dark:text-violet-300">Open remote <Icon name="lucide:external-link" class="h-3.5 w-3.5" /></a>{/if}</div>
					<dl class="space-y-3 text-xs">
						<div class="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3"><dt class="text-slate-500 dark:text-slate-400">Remote</dt><dd class="truncate font-mono text-slate-800 dark:text-slate-200" title={status.remoteUrl ?? ''}>{status.remoteUrl ?? 'Not set'}</dd></div>
						<div class="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3"><dt class="text-slate-500 dark:text-slate-400">Status</dt><dd class="font-semibold {status.hasUncommitted ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}">{status.hasUncommitted ? status.changes.length + ' uncommitted changes' : 'Clean'}</dd></div>
						<div class="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3"><dt class="text-slate-500 dark:text-slate-400">Last commit</dt><dd class="truncate text-slate-800 dark:text-slate-200">{status.lastCommitHash ? status.lastCommitHash + ' ' + (status.lastCommitMessage ?? '') : 'No commits yet'}</dd></div>
					</dl>
					{#if !status.remoteUrl}
						<form class="mt-3 grid gap-2" onsubmit={(event) => { event.preventDefault(); void connectRepository(); }}>
							<label class="block min-w-0"><span class="mb-1 block text-[11px] font-semibold text-slate-600 dark:text-slate-300">Remote URL</span><input bind:value={remoteUrl} placeholder="git@github.com:you/clopen-config.git" autocomplete="url" spellcheck="false" class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-violet-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" /></label>
							<button type="submit" disabled={busy || !remoteUrl.trim()} class="justify-self-end inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 px-2.5 py-1.5 text-xs font-semibold text-violet-700 enabled:hover:bg-violet-500/10 dark:text-violet-300 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">Set remote</button>
						</form>
					{/if}
					<div class="mt-4">
						<label for="git-sync-branch" class="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-300">Branch</label>
						<div class="flex items-center gap-2">
							<select id="git-sync-branch" aria-describedby="git-sync-branch-help" value={status.branch ?? ''} onchange={(event) => { const next = event.currentTarget.value; if (next && next !== status?.branch) void action('switch', next); }} disabled={busy || dryRun || status.needsImport || status.hasUncommitted || status.branches.length === 0} class="min-w-0 flex-1 cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">{#if status.branches.length === 0}<option value={status.branch ?? ''}>{status.branch ?? 'main'}</option>{/if}{#each status.branches as branchName (branchName)}<option value={branchName}>{branchName}</option>{/each}</select>
			<button type="button" aria-label="Fetch branches" title="Fetch branches" onclick={() => void fetchBranches()} disabled={busy || loading || fetchingBranches || !status.remoteUrl} class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors enabled:hover:bg-slate-100 enabled:hover:text-slate-700 dark:text-slate-400 dark:enabled:hover:bg-slate-800 dark:enabled:hover:text-slate-200 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
				<Icon name={fetchingBranches ? 'lucide:loader-circle' : 'lucide:refresh-cw'} class="h-4 w-4 {fetchingBranches ? 'animate-spin' : ''}" />
							</button>
						</div>
						<p id="git-sync-branch-help" class="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">Commit your changes before switching branches.</p>
					</div>
					{@render gitScopeSelect()}
				</div>
				<div class="rounded-xl border border-slate-200 bg-violet-500/5 px-3.5 py-3 text-xs leading-relaxed text-slate-600 dark:border-slate-700/60 dark:text-slate-300"><Icon name="lucide:info" class="mr-1.5 inline h-4 w-4 align-text-bottom text-violet-500" />No chat history, system settings or secret.key are included. Clopen skips common credential filenames. Review files before pushing. Git keeps every commit.</div>
				{#if status.skippedSensitive > 0}<div class="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">Skipped {status.skippedSensitive} skill file{status.skippedSensitive === 1 ? '' : 's'} with {status.skippedSensitive === 1 ? 'a credential-like name' : 'credential-like names'}.</div>{/if}
			</aside>
		</div>
	{/if}
</section>

<Dialog
	bind:isOpen={scopeChangeDialogOpen}
	bind:inputValue={scopeRemoteUrl}
	closable={!busy}
	onClose={() => { scopeChangeDialogOpen = false; scopeChangeTarget = null; scopeRemoteUrl = ''; scopeSelectValue = scope; }}
	title="Change Git scope?"
	type="warning"
	message={scopeChangeTarget ? `Root: settings, profiles, global skills, and rules. Skills: global skills only. Each scope has separate Git history. Switching scopes doesn’t move commits.\nRemote URL: leave blank to keep the current remote. If none exists, Clopen won’t create a repository. Enter a URL to create one or set or replace the remote.` : ''}
	inputPlaceholder="Remote URL (optional)"
	confirmText="Confirm"
	cancelText="Cancel"
	confirmDisabled={busy || !scopeChangeTarget}
	onConfirm={() => void confirmScopeChange()}
/>

<Dialog
	bind:isOpen={syncDialogOpen}
	onClose={() => (syncDialogOpen = false)}
	title="Sync both ways?"
	type="info"
	maxWidth="max-w-2xl"
	message={syncPreviewMessage}
	confirmText={syncingBothWays ? 'Syncing…' : 'Sync both ways'}
	cancelText="Cancel"
	confirmDisabled={busy || dryRun || status?.needsImport || status?.outOfScopeChanges !== 0 || (syncExpectedChanges > 0 && !commitMessage.trim())}
	onConfirm={() => void action('sync')}
/>

<Dialog
	bind:isOpen={remotePullDialog}
	onClose={() => (remotePullDialog = false)}
	title={scope === 'root' ? 'Use remote config' : 'Use remote skills'}
	type="warning"
	message={scope === 'root' ? 'This replaces settings, profiles, global skills, and rules on this device. Clopen saves a local backup first.' : 'This replaces global skills on this device. Clopen saves a local backup first.'}
	confirmText={scope === 'root' ? 'Pull remote config' : 'Pull remote skills'}
	cancelText="Cancel"
	confirmDisabled={busy || dryRun}
	onConfirm={() => void confirmRemotePull()}
/>

<Dialog
	bind:isOpen={discardDialogOpen}
	onClose={() => (discardDialogOpen = false)}
	title="Discard local changes"
	type="warning"
	message={scope === 'root' ? 'Reset settings, profiles, global skills, and rules to the last local Git commit? Clopen saves current data to a local backup first.' : 'Reset global skills to the last local Git commit? Clopen saves current skills to a local backup first.'}
	confirmText="Discard"
	cancelText="Cancel"
	confirmDisabled={busy || dryRun || status?.outOfScopeChanges !== 0}
	onConfirm={() => void confirmDiscard()}
/>

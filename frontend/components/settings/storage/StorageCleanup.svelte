<script lang="ts">
	/**
	 * Settings → Storage → Clean up: every cleanup, grouped by what it costs —
	 * safe to remove, comes back when needed, can't be undone — with Auto clean
	 * on top and an "auto" box on each row, so the schedule lives where the
	 * actions are instead of on a tab of its own.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import type { CleanupActionId, CleanupEstimate, StoragePolicy } from '$shared/types/storage';
	import {
		estimateCleanup, formatBytes, runPolicyNow, savePolicy, storageStore
	} from '$frontend/stores/features/storage.svelte';
	import DataManagementSettings from '../general/DataManagementSettings.svelte';
	import AutoToggle from './AutoToggle.svelte';
	import ChatCleanupDialog from './ChatCleanupDialog.svelte';
	import CleanupActionRow from './CleanupActionRow.svelte';
	import WorktreeCleanupDialog from './WorktreeCleanupDialog.svelte';
	import { ACTION_COPY, GROUP_COPY, formatRelative, freeUpSpace, safePending, safePendingBytes } from './storage-copy';

	const INTERVALS = [
		{ value: 6, label: 'Every 6 hours' },
		{ value: 12, label: 'Every 12 hours' },
		{ value: 24, label: 'Daily' },
		{ value: 72, label: 'Every 3 days' },
		{ value: 168, label: 'Weekly' }
	];

	let chatsOpen = $state(false);
	let worktreesOpen = $state(false);
	let showHistory = $state(false);
	let cleaning = $state(false);
	let saving = $state(false);
	let oldChats = $state<CleanupEstimate | null>(null);
	let oldWorktrees = $state<CleanupEstimate | null>(null);

	const policy = $derived(storageStore.policy);
	const rowsOf = (group: 'safe' | 'returns') =>
		storageStore.actions.filter(action => !action.projectScoped && ACTION_COPY[action.id]?.group === group).map(action => action.id);
	const safeRows = $derived(rowsOf('safe'));
	const returnRows = $derived(rowsOf('returns'));
	const pendingBytes = $derived(safePendingBytes());
	const pendingCount = $derived(safePending().length);

	// Sizes for the two "Review" rows, again after every scan.
	$effect(() => {
		void storageStore.report?.generatedAt;
		estimateCleanup({ action: 'delete-old-chats', olderThanDays: 90 }).then(result => (oldChats = result)).catch(() => {});
		estimateCleanup({ action: 'stale-worktrees', olderThanDays: 60 }).then(result => (oldWorktrees = result)).catch(() => {});
	});

	async function update(next: StoragePolicy): Promise<void> {
		saving = true;
		try {
			await savePolicy(next);
		} catch (error) {
			addNotification({ type: 'error', title: 'Auto clean', message: error instanceof Error ? error.message : 'Could not save', duration: 5000 });
		} finally {
			saving = false;
		}
	}

	async function runNow(): Promise<void> {
		await runPolicyNow();
		addNotification({ type: 'info', title: 'Auto clean', message: 'Running the ticked cleanups now.', duration: 4000 });
	}

	async function removeAll(): Promise<void> {
		cleaning = true;
		try {
			await freeUpSpace();
		} finally {
			cleaning = false;
		}
	}

	function sizeOf(estimate: CleanupEstimate | null, unit: string): string | null {
		if (!estimate || estimate.items === 0) return null;
		const bytes = estimate.bytes > 0 ? ` · ${estimate.upperBound ? '≤ ' : ''}${formatBytes(estimate.bytes)}` : '';
		return `${estimate.items} ${unit}${bytes}`;
	}

	function actionLabel(id: CleanupActionId): string {
		return ACTION_COPY[id]?.label ?? id;
	}

	const history = $derived(showHistory ? storageStore.history : []);
</script>

<div class="flex flex-col gap-3">
	<!-- Auto clean -->
	{#if policy}
		<div class="flex items-center gap-3 flex-wrap px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50">
			<button
				type="button"
				role="switch"
				aria-checked={policy.enabled}
				title="Auto clean"
				aria-label="Auto clean"
				disabled={saving}
				onclick={() => update({ ...policy, enabled: !policy.enabled })}
				class="relative w-9 h-5 rounded-full transition-colors duration-200 shrink-0 cursor-pointer {policy.enabled ? 'bg-violet-600' : 'bg-slate-300 dark:bg-slate-600'}"
			>
				<span class="absolute top-0.5 left-0 w-4 h-4 rounded-full bg-white shadow-sm transition-transform duration-200 {policy.enabled ? 'translate-x-4.5' : 'translate-x-0.5'}"></span>
			</button>
			<div class="min-w-0 flex-1">
				<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">Auto clean</div>
				<div class="text-2xs text-slate-500 truncate">Last run {formatRelative(policy.lastRunAt)}</div>
			</div>
			{#if policy.enabled}
				<select
					value={policy.intervalHours}
					disabled={saving}
					aria-label="How often"
					onchange={(event) => update({ ...policy, intervalHours: Number((event.currentTarget as HTMLSelectElement).value) })}
					class="px-2 py-1 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer"
				>
					{#each INTERVALS as interval (interval.value)}
						<option value={interval.value}>{interval.label}</option>
					{/each}
				</select>
				<button
					type="button"
					onclick={runNow}
					disabled={storageStore.running !== null}
					class="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 enabled:hover:text-violet-600 transition-colors cursor-pointer disabled:opacity-50"
				>
					<Icon name="lucide:play" class="w-3 h-3" />
					Run now
				</button>
			{/if}
			{#if storageStore.history.length > 0}
				<button type="button" class="text-2xs text-violet-600 dark:text-violet-400 hover:underline cursor-pointer" onclick={() => (showHistory = !showHistory)}>
					{showHistory ? 'Hide history' : 'History'}
				</button>
			{/if}
		</div>

		{#if showHistory}
			<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 divide-y divide-slate-200 dark:divide-slate-700/60 max-h-64 overflow-y-auto">
				{#each history as run (run.id)}
					<div class="flex items-center gap-3 px-4 py-1.5" title={run.error ?? ''}>
						<Icon name={run.error ? 'lucide:triangle-alert' : 'lucide:circle-check'} class="w-3.5 h-3.5 shrink-0 {run.error ? 'text-amber-500' : 'text-emerald-500'}" />
						<span class="text-xs text-slate-800 dark:text-slate-200 truncate">{actionLabel(run.action)}</span>
						<span class="text-2xs text-slate-500 truncate">{run.trigger === 'auto' ? 'auto' : run.trigger === 'delete' ? 'after a delete' : 'by hand'} · {formatRelative(run.startedAt)}</span>
						<span class="ml-auto text-xs font-mono text-slate-700 dark:text-slate-300 shrink-0">{formatBytes(run.freedBytes)}</span>
					</div>
				{/each}
			</div>
		{/if}
	{/if}

	<!-- Safe to remove -->
	<section class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 overflow-hidden">
		<header class="flex items-center gap-2 px-4 py-2 border-b border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-900/30">
			<span class="w-2 h-2 rounded-full {GROUP_COPY.safe.dot}"></span>
			<span class="text-xs font-semibold text-slate-700 dark:text-slate-300">{GROUP_COPY.safe.label}</span>
			<button
				type="button"
				disabled={cleaning || storageStore.running !== null || pendingCount === 0}
				onclick={removeAll}
				class="ml-auto inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-lg bg-violet-600 text-white enabled:hover:bg-violet-700 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
			>
				{#if cleaning}<Icon name="lucide:loader-circle" class="w-3 h-3 animate-spin" />{/if}
				{pendingCount === 0 ? 'All clean' : `Remove all${pendingBytes > 0 ? ` · ${formatBytes(pendingBytes)}` : ''}`}
			</button>
		</header>
		<div class="divide-y divide-slate-200 dark:divide-slate-700/60">
			{#each safeRows as action (action)}
				<CleanupActionRow {action} showAuto />
			{/each}
		</div>
	</section>

	<!-- Comes back when needed -->
	<section class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 overflow-hidden">
		<header class="flex items-center gap-2 px-4 py-2 border-b border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-900/30">
			<span class="w-2 h-2 rounded-full {GROUP_COPY.returns.dot}"></span>
			<span class="text-xs font-semibold text-slate-700 dark:text-slate-300">{GROUP_COPY.returns.label}</span>
		</header>
		<div class="divide-y divide-slate-200 dark:divide-slate-700/60">
			{#each returnRows as action (action)}
				<CleanupActionRow {action} showAuto />
			{/each}
		</div>
	</section>

	<!-- Can't be undone -->
	<section class="rounded-xl border border-red-500/20 bg-white dark:bg-slate-800/50 overflow-hidden">
		<header class="flex items-center gap-2 px-4 py-2 border-b border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-900/30">
			<span class="w-2 h-2 rounded-full {GROUP_COPY.permanent.dot}"></span>
			<span class="text-xs font-semibold text-slate-700 dark:text-slate-300">{GROUP_COPY.permanent.label}</span>
		</header>
		<div class="divide-y divide-slate-200 dark:divide-slate-700/60">
			<!-- Old chats: one row and one "auto" box. Auto cleans up (keeps the
			     messages); deleting on a schedule is only shown, to switch off,
			     where an earlier version let someone switch it on. -->
			<div class="flex items-center gap-3 px-4 py-2 min-w-0">
				<div class="flex-1 min-w-0">
					<div class="text-[13px] font-semibold text-slate-900 dark:text-slate-100">Old chats</div>
					<p class="text-xs text-slate-500 dark:text-slate-400 truncate">Removes screenshots, keeps messages</p>
				</div>
				{#if sizeOf(oldChats, 'over 90d')}
					<span class="shrink-0 text-xs font-mono font-semibold text-slate-700 dark:text-slate-300">{sizeOf(oldChats, 'over 90d')}</span>
				{/if}
				<span class="flex flex-col items-end gap-0.5 shrink-0">
					<AutoToggle action="slim-old-chats" />
					{#if policy?.actions['delete-old-chats']?.enabled}
						<AutoToggle action="delete-old-chats" label="auto delete" />
					{/if}
				</span>
				<button
					type="button"
					disabled={storageStore.running !== null}
					onclick={() => (chatsOpen = true)}
					class="shrink-0 min-w-[4.5rem] px-2.5 py-1 text-xs font-semibold rounded-lg border border-red-500/30 text-red-600 dark:text-red-400 enabled:hover:bg-red-500/10 transition-colors cursor-pointer disabled:opacity-50"
				>
					Review
				</button>
			</div>
			<CleanupActionRow action="stale-worktrees" showAuto onReview={() => (worktreesOpen = true)} sizeOverride={sizeOf(oldWorktrees, 'over 60d')} />
		</div>
	</section>

	<DataManagementSettings />
</div>

<ChatCleanupDialog bind:isOpen={chatsOpen} />
<WorktreeCleanupDialog bind:isOpen={worktreesOpen} />

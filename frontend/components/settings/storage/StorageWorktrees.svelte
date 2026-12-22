<script lang="ts">
	/**
	 * A project's worktrees, one row each: what it measures, how old it is, and
	 * what it has not applied. The "Unused worktrees" cleanup only takes those
	 * with nothing to apply, so a project whose worktrees all hold changes had no
	 * way to get rid of them here — and its button read "Clean". Each row can be
	 * deleted, changes and all, after a confirmation that names what goes.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import type { StorageWorktreeEntry } from '$shared/types/storage';
	import {
		deleteWorktreeFromStorage, formatBytes, loadProjectWorktrees, storageStore
	} from '$frontend/stores/features/storage.svelte';
	import CleanupConfirm from './CleanupConfirm.svelte';
	import { formatRelative, type CleanupEffects } from './storage-copy';

	interface Props {
		projectId: string;
	}

	const { projectId }: Props = $props();

	let worktrees = $state<StorageWorktreeEntry[] | null>(null);
	let loading = $state(false);
	let failed = $state<string | null>(null);
	let deleting = $state<string | null>(null);
	let confirm = $state<StorageWorktreeEntry | null>(null);
	let confirmOpen = $state(false);

	const pendingTotal = $derived((worktrees ?? []).filter(w => (w.pendingChanges ?? 0) > 0).length);
	const unknownTotal = $derived((worktrees ?? []).filter(w => w.pendingChanges === null).length);

	let seq = 0;
	async function load(): Promise<void> {
		const mine = ++seq;
		loading = true;
		try {
			const list = await loadProjectWorktrees(projectId);
			if (mine === seq) {
				worktrees = list;
				failed = null;
			}
		} catch (error) {
			if (mine === seq) failed = error instanceof Error ? error.message : 'Could not list worktrees';
		} finally {
			if (mine === seq) loading = false;
		}
	}

	// Again after every scan: a cleanup or a deletion elsewhere moves the list.
	$effect(() => {
		void projectId;
		void storageStore.report?.generatedAt;
		void load();
	});

	function ask(worktree: StorageWorktreeEntry): void {
		confirm = worktree;
		confirmOpen = true;
	}

	const confirmEffects = $derived.by((): CleanupEffects | null => {
		const w = confirm;
		if (!w) return null;
		const lose = ['The folder, build output included'];
		if (w.pendingChanges === null) lose.unshift('Any unsaved changes (couldn’t check)');
		else if (w.pendingChanges > 0) lose.unshift(`${w.pendingChanges} unsaved change${w.pendingChanges === 1 ? '' : 's'}`);
		const keep = w.sessionCount > 0 ? [`Its ${w.sessionCount} chat${w.sessionCount === 1 ? '' : 's'}, moved to the project`] : [];
		return { lose, keep };
	});
	const confirmSubject = $derived(confirm ? `${confirm.name} · ${confirm.reflinked ? 'up to ' : ''}${formatBytes(confirm.bytes)}` : null);

	async function remove(): Promise<void> {
		const worktree = confirm;
		confirmOpen = false;
		if (!worktree) return;
		deleting = worktree.id;
		try {
			const { freedBytes } = await deleteWorktreeFromStorage(worktree.id);
			addNotification({ type: 'success', title: 'Worktree deleted', message: `Freed ${formatBytes(freedBytes)}`, duration: 5000 });
			await load();
		} catch (error) {
			addNotification({ type: 'error', title: 'Worktree', message: error instanceof Error ? error.message : 'Could not delete the worktree', duration: 6000 });
		} finally {
			deleting = null;
			confirm = null;
		}
	}
</script>

<div class="px-4 py-3">
	<div class="flex items-center gap-2 mb-1.5">
		<span class="text-2xs font-semibold uppercase tracking-wide text-slate-500">Worktrees</span>
		{#if worktrees}
			<span class="text-2xs text-slate-500">
				{worktrees.length} · {pendingTotal} with unsaved changes{unknownTotal > 0 ? ` · ${unknownTotal} unchecked` : ''}
			</span>
		{/if}
		{#if loading}
			<Icon name="lucide:loader-circle" class="w-3 h-3 animate-spin text-slate-400" />
		{/if}
	</div>

	{#if failed}
		<p class="text-xs text-red-600 dark:text-red-400">{failed}</p>
	{:else if worktrees && worktrees.length === 0}
		<p class="text-xs text-slate-500">No worktrees.</p>
	{:else if worktrees}
		<div class="flex flex-col divide-y divide-slate-200 dark:divide-slate-700/60 rounded-lg border border-slate-200 dark:border-slate-700/60">
			{#each worktrees as worktree (worktree.id)}
				<div class="flex items-center gap-3 px-3 py-2 min-w-0">
					<Icon name="lucide:git-branch" class="w-3.5 h-3.5 text-slate-400 shrink-0" />
					<div class="flex-1 min-w-0">
						<div class="text-xs font-medium text-slate-800 dark:text-slate-200 truncate" title={worktree.path}>{worktree.name}</div>
						<div class="text-2xs text-slate-500 truncate">
							{#if worktree.pendingChanges === null}
								<span class="text-amber-600 dark:text-amber-400">changes unchecked</span>
							{:else if worktree.pendingChanges > 0}
								<span class="text-amber-600 dark:text-amber-400">{worktree.pendingChanges} unsaved change{worktree.pendingChanges === 1 ? '' : 's'}</span>
							{:else}
								no unsaved changes
							{/if}
							· opened {formatRelative(worktree.lastOpenedAt ?? worktree.createdAt)}
							{#if worktree.running}· <span class="text-violet-600 dark:text-violet-400">chat running</span>{/if}
						</div>
					</div>
					<span class="text-xs font-mono text-slate-700 dark:text-slate-300 shrink-0" title={worktree.reflinked ? 'Shares most of its blocks with the project; deleting it frees less' : ''}>
						{worktree.reflinked ? '≤ ' : ''}{formatBytes(worktree.bytes)}
					</span>
					<button
						type="button"
						disabled={worktree.running || deleting !== null || storageStore.running !== null}
						onclick={() => ask(worktree)}
						class="shrink-0 inline-flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded-md border border-red-500/30 text-red-600 dark:text-red-400 enabled:hover:bg-red-500/10 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
						aria-label="Delete worktree {worktree.name}"
					>
						{#if deleting === worktree.id}
							<Icon name="lucide:loader-circle" class="w-3 h-3 animate-spin" />
						{:else}
							<Icon name="lucide:trash-2" class="w-3 h-3" />
						{/if}
						Delete
					</button>
				</div>
			{/each}
		</div>
	{/if}
</div>

<CleanupConfirm
	bind:isOpen={confirmOpen}
	title="Delete worktree"
	subject={confirmSubject}
	effects={confirmEffects}
	confirmText="Delete"
	danger
	onConfirm={() => void remove()}
/>

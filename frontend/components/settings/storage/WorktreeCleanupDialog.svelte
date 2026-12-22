<script lang="ts">
	/**
	 * Remove old worktrees in bulk: an age, a project, the count — and why the
	 * others are kept. Only worktrees with nothing left to apply are ever taken
	 * here; those with changes are deleted one by one under Projects.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import type { CleanupEstimate, CleanupRequest } from '$shared/types/storage';
	import { estimateCleanup, formatBytes, runCleanup, storageStore } from '$frontend/stores/features/storage.svelte';
	import CleanupConfirm from './CleanupConfirm.svelte';
	import { ACTION_COPY, notifyResult } from './storage-copy';

	interface Props {
		isOpen: boolean;
		projectId?: string | null;
		lockProject?: boolean;
	}

	let { isOpen = $bindable(), projectId = null, lockProject = false }: Props = $props();

	const AGE_OPTIONS = [7, 14, 30, 60, 90, 180, 365];

	let age = $state(60);
	let where = $state<string | null>(null);
	let estimate = $state<CleanupEstimate | null>(null);
	let estimating = $state(false);
	let running = $state(false);

	$effect(() => {
		if (isOpen) where = projectId;
	});

	const request = $derived<CleanupRequest>({ action: 'stale-worktrees', projectId: where, olderThanDays: age });
	const projects = $derived((storageStore.report?.projects ?? []).filter(project => project.worktreeCount > 0));

	let seq = 0;
	$effect(() => {
		if (!isOpen) return;
		const current = request;
		const mine = ++seq;
		estimating = true;
		estimateCleanup(current)
			.then(result => { if (mine === seq) estimate = result; })
			.catch(() => { if (mine === seq) estimate = null; })
			.finally(() => { if (mine === seq) estimating = false; });
	});

	const count = $derived(estimate?.items ?? 0);
	const keptText = $derived.by(() => {
		const held = estimate?.held;
		if (!held) return null;
		const parts = [
			held.pending > 0 ? `${held.pending} have unsaved changes` : null,
			held.unknown > 0 ? `${held.unknown} couldn’t be checked` : null,
			held.running > 0 ? `${held.running} are in use` : null,
			held.recent > 0 ? `${held.recent} were opened recently` : null
		].filter(Boolean);
		return parts.length > 0 ? `Kept: ${parts.join(', ')}. Delete those in Projects.` : null;
	});

	async function run(): Promise<void> {
		if (count === 0 || running) return;
		running = true;
		try {
			notifyResult(ACTION_COPY['stale-worktrees'].label, await runCleanup(request));
			isOpen = false;
		} catch (error) {
			addNotification({ type: 'error', title: 'Worktrees', message: error instanceof Error ? error.message : 'Cleanup failed', duration: 6000 });
		} finally {
			running = false;
		}
	}

	const selectClass = 'w-full px-2 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer disabled:opacity-60';
</script>

<CleanupConfirm
	bind:isOpen
	title="Remove old worktrees"
	effects={ACTION_COPY['stale-worktrees'].effects}
	confirmText={`Remove${count > 0 ? ` ${count}` : ''}`}
	danger
	disabled={count === 0 || estimating}
	busy={running}
	onConfirm={() => void run()}
>
	{#snippet options()}
		<div class="grid grid-cols-2 gap-2">
			<label class="flex flex-col gap-1 text-xs font-medium text-slate-500">
				Unused for
				<select bind:value={age} class={selectClass}>
					{#each AGE_OPTIONS as option (option)}
						<option value={option}>{option} days</option>
					{/each}
				</select>
			</label>
			<label class="flex flex-col gap-1 text-xs font-medium text-slate-500">
				Project
				<select bind:value={where} disabled={lockProject} class={selectClass}>
					<option value={null}>All projects</option>
					{#each projects as project (project.projectId)}
						<option value={project.projectId}>{project.name}</option>
					{/each}
				</select>
			</label>
		</div>
	{/snippet}
	{#snippet footnote()}
		<div class="flex flex-col gap-1 px-3 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-sm text-slate-700 dark:text-slate-300">
			<span class="inline-flex items-center gap-2">
				{#if estimating}
					<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
					Checking…
				{:else if count === 0}
					Nothing to remove.
				{:else}
					{count} worktree{count === 1 ? '' : 's'}{estimate && estimate.bytes > 0 ? ` · ${estimate.upperBound ? 'up to ' : ''}${formatBytes(estimate.bytes)}` : ''}
				{/if}
			</span>
			{#if keptText && !estimating}
				<span class="text-xs text-amber-600 dark:text-amber-400">{keptText}</span>
			{/if}
		</div>
	{/snippet}
</CleanupConfirm>

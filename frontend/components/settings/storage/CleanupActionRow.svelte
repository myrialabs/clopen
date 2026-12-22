<script lang="ts">
	/**
	 * One cleanup on one line: a short name, a description that says on its own
	 * what goes, what it would free, the button, and whether Auto clean runs it.
	 *
	 * Parameterless actions are priced by the last scan; project-scoped ones on
	 * demand. Anything not in the "safe" group asks before it runs. A button
	 * with nothing to do says why when something exists but is kept, instead of
	 * reading "Clean".
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { debug } from '$shared/utils/logger';
	import type { CleanupActionId, CleanupEstimate } from '$shared/types/storage';
	import { estimateCleanup, formatBytes, isSpent, runCleanup, storageStore } from '$frontend/stores/features/storage.svelte';
	import AutoToggle from './AutoToggle.svelte';
	import CleanupConfirm from './CleanupConfirm.svelte';
	import { ACTION_COPY, notifyResult } from './storage-copy';

	interface Props {
		action: CleanupActionId;
		projectId?: string | null;
		/** Show the "auto" control (Clean up tab; not inside a project). */
		showAuto?: boolean;
		/** Replaces running the action: opens a dialog with its options instead. */
		onReview?: () => void;
		/** Shown instead of the estimate when the caller prices the row itself. */
		sizeOverride?: string | null;
		/** Words for a row that stands for more than this one action (Suggestions). */
		labelOverride?: string;
		descriptionOverride?: string;
	}

	const {
		action, projectId = null, showAuto = false, onReview, sizeOverride, labelOverride, descriptionOverride
	}: Props = $props();

	let onDemand = $state<CleanupEstimate | null>(null);
	let estimating = $state(false);
	let confirmOpen = $state(false);

	const meta = $derived(storageStore.actions.find(item => item.id === action) ?? null);
	const copy = $derived(ACTION_COPY[action]);
	const needsOnDemand = $derived(!onReview && !!meta && (meta.usesAge || meta.projectScoped));
	const estimate = $derived(
		needsOnDemand ? onDemand : (storageStore.report?.estimates.find(item => item.action === action) ?? null)
	);
	const busy = $derived(storageStore.running !== null);
	const runningThis = $derived(storageStore.running === action);
	const spent = $derived(!needsOnDemand && isSpent({ action, projectId }));
	const nothingToDo = $derived(!onReview && (spent || (!!estimate && estimate.items === 0)));
	const description = $derived(
		descriptionOverride ?? (action === 'compact-database' && storageStore.report && !storageStore.report.database.incrementalVacuum
			? 'First time pauses about a minute'
			: copy.description)
	);
	const sizeText = $derived.by(() => {
		if (sizeOverride !== undefined) return sizeOverride;
		if (!estimate || spent || estimate.items === 0) return null;
		if (estimate.bytes > 0) return `${estimate.upperBound ? '≤ ' : ''}${formatBytes(estimate.bytes)}`;
		return `${estimate.items}`;
	});

	let requestSeq = 0;
	async function refreshEstimate(): Promise<void> {
		if (!needsOnDemand) return;
		const seq = ++requestSeq;
		estimating = true;
		try {
			const result = await estimateCleanup({ action, projectId });
			if (seq === requestSeq) onDemand = result;
		} catch (error) {
			debug.warn('settings', `Could not price ${action}:`, error);
		} finally {
			if (seq === requestSeq) estimating = false;
		}
	}

	$effect(() => {
		void storageStore.report?.generatedAt;
		if (needsOnDemand) void refreshEstimate();
	});

	async function run(): Promise<void> {
		confirmOpen = false;
		try {
			notifyResult(copy.label, await runCleanup({ action, projectId }));
			void refreshEstimate();
		} catch (error) {
			addNotification({ type: 'error', title: copy.label, message: error instanceof Error ? error.message : 'Cleanup failed', duration: 6000 });
		}
	}

	const confirmSubject = $derived(sizeText ? `Frees ${estimate?.upperBound ? 'up to ' : 'about '}${sizeText.replace('≤ ', '')}` : null);

	function start(): void {
		if (onReview) onReview();
		else if (copy.group === 'safe' || !copy.effects) void run();
		else confirmOpen = true;
	}
</script>

<div class="flex items-center gap-3 px-4 py-2 min-w-0">
	<div class="flex-1 min-w-0">
		<div class="text-[13px] font-semibold text-slate-900 dark:text-slate-100 truncate">{labelOverride ?? copy.label}</div>
		<p class="text-xs text-slate-500 dark:text-slate-400 truncate">{description}</p>
	</div>

	{#if sizeText}
		<span class="shrink-0 text-xs font-mono font-semibold text-slate-700 dark:text-slate-300">{sizeText}</span>
	{/if}

	{#if showAuto}
		<AutoToggle {action} />
	{/if}

	<button
		type="button"
		disabled={busy || estimating || nothingToDo}
		onclick={start}
		class="shrink-0 inline-flex items-center gap-1.5 min-w-[4.5rem] justify-center px-2.5 py-1 text-xs font-semibold rounded-lg border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed
		{copy.group === 'permanent'
			? 'border-red-500/30 text-red-600 dark:text-red-400 enabled:hover:bg-red-500/10'
			: 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 enabled:hover:border-violet-500/40 enabled:hover:text-violet-600 dark:enabled:hover:text-violet-400'}"
	>
		{#if runningThis}
			<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
		{:else if nothingToDo}
			<Icon name="lucide:circle-check" class="w-3.5 h-3.5" />
			Clean
		{:else}
			{onReview ? 'Review' : copy.button}
		{/if}
	</button>
</div>

<CleanupConfirm
	bind:isOpen={confirmOpen}
	title={copy.label}
	subject={confirmSubject}
	effects={copy.effects}
	confirmText={copy.button}
	danger={copy.group === 'permanent'}
	onConfirm={() => void run()}
/>

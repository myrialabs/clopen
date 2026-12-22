<script lang="ts">
	/**
	 * Settings → Storage → Overview: how much Clopen uses, one safe button that
	 * frees what nothing uses, and at most three suggestions for the biggest
	 * things worth a decision. Everything else is on Clean up.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { setActiveSection } from '$frontend/stores/ui/settings-modal.svelte';
	import type { CleanupActionId, CleanupEstimate } from '$shared/types/storage';
	import { diskStore, estimateCleanup, formatBytes, storageStore } from '$frontend/stores/features/storage.svelte';
	import ChatCleanupDialog from './ChatCleanupDialog.svelte';
	import CleanupActionRow from './CleanupActionRow.svelte';
	import WorktreeCleanupDialog from './WorktreeCleanupDialog.svelte';
	import { CATEGORY_COPY, engineLabel, freeUpSpace, safePending, safePendingBytes } from './storage-copy';

	/** Below this a suggestion is not worth a line. */
	const SUGGEST_BYTES = 100 * 1024 * 1024;

	let cleaning = $state(false);
	let chatsOpen = $state(false);
	let worktreesOpen = $state(false);
	let showEngines = $state(false);
	let oldChats = $state<CleanupEstimate | null>(null);
	let oldWorktrees = $state<CleanupEstimate | null>(null);

	const report = $derived(storageStore.report);
	const categories = $derived(report ? [...report.categories].filter(c => c.bytes > 0).sort((a, b) => b.bytes - a.bytes) : []);
	const pendingBytes = $derived(safePendingBytes());
	const pendingCount = $derived(safePending().length);
	const disk = $derived(diskStore.status ?? (report?.disk ? { ...report.disk, level: 'ok' as const } : null));

	$effect(() => {
		void report?.generatedAt;
		estimateCleanup({ action: 'delete-old-chats', olderThanDays: 90 }).then(result => (oldChats = result)).catch(() => {});
		estimateCleanup({ action: 'stale-worktrees', olderThanDays: 60 }).then(result => (oldWorktrees = result)).catch(() => {});
	});

	interface Suggestion {
		id: string;
		action: CleanupActionId;
		bytes: number;
		label?: string;
		description?: string;
		review?: () => void;
		size?: string;
	}

	const suggestions = $derived.by((): Suggestion[] => {
		const list: Suggestion[] = [];
		const of = (action: CleanupActionId) => report?.estimates.find(estimate => estimate.action === action);
		for (const action of ['tool-caches', 'compact-database', 'browser-cache'] as CleanupActionId[]) {
			const estimate = of(action);
			if (estimate && estimate.bytes >= SUGGEST_BYTES) list.push({ id: action, action, bytes: estimate.bytes });
		}
		if (oldChats && oldChats.bytes >= SUGGEST_BYTES) {
			list.push({
				id: 'old-chats', action: 'delete-old-chats', bytes: oldChats.bytes, label: 'Old chats',
				description: `${oldChats.items} not opened in 90 days`, review: () => (chatsOpen = true), size: formatBytes(oldChats.bytes)
			});
		}
		if (oldWorktrees && oldWorktrees.items > 0) {
			list.push({
				id: 'old-worktrees', action: 'stale-worktrees', bytes: oldWorktrees.bytes, label: 'Old worktrees',
				description: `${oldWorktrees.items} unused project copies`, review: () => (worktreesOpen = true),
				size: `${oldWorktrees.upperBound ? '≤ ' : ''}${formatBytes(oldWorktrees.bytes)}`
			});
		}
		return list.sort((a, b) => b.bytes - a.bytes).slice(0, 3);
	});

	async function freeUp(): Promise<void> {
		cleaning = true;
		try {
			await freeUpSpace();
		} finally {
			cleaning = false;
		}
	}
</script>

{#if report}
	<div class="flex flex-col gap-3">
		<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 px-4 py-3.5">
			<div class="flex items-end justify-between gap-3 flex-wrap">
				<div class="min-w-0">
					<div class="text-2xs font-semibold uppercase tracking-wide text-slate-500">Clopen uses</div>
					<div class="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono">{formatBytes(report.totalBytes)}</div>
				</div>
				{#if disk}
					<div class="text-right text-xs">
						<div class="font-semibold {disk.level === 'critical' ? 'text-red-600 dark:text-red-400' : disk.level === 'low' ? 'text-amber-600 dark:text-amber-400' : 'text-slate-700 dark:text-slate-300'}">
							{#if disk.level !== 'ok'}<Icon name="lucide:triangle-alert" class="inline w-3.5 h-3.5 -mt-0.5" />{/if}
							{formatBytes(disk.freeBytes)} free on disk
						</div>
						<div class="text-slate-500">of {formatBytes(disk.totalBytes)}</div>
					</div>
				{/if}
			</div>
			<button
				type="button"
				disabled={cleaning || storageStore.running !== null || pendingCount === 0}
				onclick={freeUp}
				class="mt-3 w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-violet-600 text-white enabled:hover:bg-violet-700 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
				title="Removes only what nothing uses"
			>
				{#if cleaning}
					<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin" />
					Freeing up space…
				{:else if pendingCount === 0}
					<Icon name="lucide:circle-check" class="w-4 h-4" />
					Nothing unused
				{:else}
					<Icon name="lucide:brush-cleaning" class="w-4 h-4" />
					Free up space{pendingBytes > 0 ? ` · ${formatBytes(pendingBytes)}` : ''}
				{/if}
			</button>
		</div>

		{#if suggestions.length > 0}
			<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 overflow-hidden">
				<div class="px-4 pt-2.5 pb-1 text-2xs font-semibold uppercase tracking-wide text-slate-500">Suggestions</div>
				<div class="divide-y divide-slate-200 dark:divide-slate-700/60">
					{#each suggestions as item (item.id)}
						<CleanupActionRow
							action={item.action}
							labelOverride={item.label}
							descriptionOverride={item.description}
							onReview={item.review}
							sizeOverride={item.size}
						/>
					{/each}
				</div>
			</div>
		{/if}

		<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 overflow-hidden">
			<div class="px-4 pt-3">
				<div class="text-2xs font-semibold uppercase tracking-wide text-slate-500 mb-2">What uses space</div>
				<div class="h-2.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden flex">
					{#each categories as category (category.id)}
						<div class="h-full {CATEGORY_COPY[category.id].color}" style="width: {(category.bytes / Math.max(1, report.totalBytes)) * 100}%" title="{CATEGORY_COPY[category.id].label}: {formatBytes(category.bytes)}"></div>
					{/each}
				</div>
			</div>
			<div class="grid grid-cols-1 @md:grid-cols-2 gap-x-4 gap-y-2 px-4 py-3">
				{#each categories as category (category.id)}
					<div class="flex items-center gap-2 min-w-0" title={CATEGORY_COPY[category.id].hint}>
						<span class="w-2 h-2 rounded-full shrink-0 {CATEGORY_COPY[category.id].color}"></span>
						<span class="text-xs text-slate-700 dark:text-slate-300 truncate">{CATEGORY_COPY[category.id].label}</span>
						<span class="ml-auto shrink-0 text-xs font-mono font-semibold text-slate-900 dark:text-slate-100">{formatBytes(category.bytes)}</span>
						{#if category.id === 'stack'}
							<button type="button" class="shrink-0 text-3xs text-violet-600 dark:text-violet-400 hover:underline cursor-pointer" onclick={() => setActiveSection('stack')}>Manage</button>
						{/if}
					</div>
				{/each}
			</div>

			{#if report.engines.length > 0}
				<div class="border-t border-slate-200 dark:border-slate-700/50">
					<button
						type="button"
						class="flex items-center gap-1.5 w-full px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-400 cursor-pointer"
						aria-expanded={showEngines}
						onclick={() => (showEngines = !showEngines)}
					>
						<Icon name="lucide:chevron-right" class="w-3.5 h-3.5 transition-transform {showEngines ? 'rotate-90' : ''}" />
						By engine
					</button>
					{#if showEngines}
						<!-- Sessions and tool downloads apart: "134 sessions · 9.5 GB" read as
						     heavy sessions when 8.5 GB of it was a model download. -->
						<div class="grid grid-cols-1 @md:grid-cols-2 gap-x-4 gap-y-2 px-4 pb-3">
							{#each report.engines as engine (engine.engine)}
								{@const cache = engine.cacheBytes ?? 0}
								<div class="flex items-center gap-2 min-w-0" title="{formatBytes(Math.max(0, engine.otherBytes - cache))} logs, plugins and sign-ins">
									<span class="text-xs text-slate-700 dark:text-slate-300 truncate">{engineLabel(engine.engine)}</span>
									<span class="text-3xs text-slate-400 truncate">
										{engine.transcriptCount} sessions {formatBytes(engine.transcriptBytes)}{cache > 0 ? ` · agent downloads ${formatBytes(cache)}` : ''}
									</span>
									<span class="ml-auto shrink-0 text-xs font-mono font-semibold text-slate-900 dark:text-slate-100">{formatBytes(engine.transcriptBytes + engine.otherBytes)}</span>
								</div>
							{/each}
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</div>
{/if}

<ChatCleanupDialog bind:isOpen={chatsOpen} />
<WorktreeCleanupDialog bind:isOpen={worktreesOpen} />

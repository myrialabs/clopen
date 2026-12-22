<script lang="ts">
	/**
	 * A project's heaviest chats, so the few that weigh the most — one chat of
	 * screenshots can be a hundred megabytes — can be cleaned up on their own.
	 * One button per chat opens the same dialog as the bulk cleanup.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import type { StorageChatEntry } from '$shared/types/storage';
	import { formatBytes, loadProjectChats, storageStore } from '$frontend/stores/features/storage.svelte';
	import ChatCleanupDialog from './ChatCleanupDialog.svelte';
	import { formatRelative } from './storage-copy';

	interface Props {
		projectId: string;
	}

	const { projectId }: Props = $props();

	const PAGE = 10;

	let chats = $state<StorageChatEntry[] | null>(null);
	let loading = $state(false);
	let showAll = $state(false);
	let target = $state<StorageChatEntry | null>(null);
	let dialogOpen = $state(false);

	const visible = $derived(chats ? (showAll ? chats : chats.slice(0, PAGE)) : []);

	let seq = 0;
	async function load(): Promise<void> {
		const mine = ++seq;
		loading = true;
		try {
			const list = await loadProjectChats(projectId, 50);
			if (mine === seq) chats = list.filter(chat => chat.bytes > 0);
		} catch (error) {
			if (mine === seq) addNotification({ type: 'error', title: 'Storage', message: error instanceof Error ? error.message : 'Could not list chats', duration: 5000 });
		} finally {
			if (mine === seq) loading = false;
		}
	}

	$effect(() => {
		void projectId;
		void storageStore.report?.generatedAt;
		void load();
	});

	function open(chat: StorageChatEntry): void {
		target = chat;
		dialogOpen = true;
	}
</script>

<div class="px-4 py-3">
	<div class="flex items-center gap-2 mb-1.5">
		<span class="text-2xs font-semibold uppercase tracking-wide text-slate-500">Largest chats</span>
		{#if loading}
			<Icon name="lucide:loader-circle" class="w-3 h-3 animate-spin text-slate-400" />
		{/if}
	</div>
	{#if chats && chats.length === 0}
		<p class="text-xs text-slate-500">No chats with content.</p>
	{:else if chats}
		<div class="flex flex-col divide-y divide-slate-200 dark:divide-slate-700/60 rounded-lg border border-slate-200 dark:border-slate-700/60">
			{#each visible as chat (chat.id)}
				<div class="flex items-center gap-3 px-3 py-2 min-w-0">
					<div class="flex-1 min-w-0">
						<div class="text-xs font-medium text-slate-800 dark:text-slate-200 truncate" title={chat.title ?? ''}>{chat.title?.trim() || 'Untitled chat'}</div>
						<div class="text-2xs text-slate-500 truncate">
							{chat.messageCount} message{chat.messageCount === 1 ? '' : 's'} · active {formatRelative(chat.lastActivityAt)}{chat.slimmed ? ' · cleaned up' : ''}{#if chat.running} · <span class="text-violet-600 dark:text-violet-400">running</span>{/if}
						</div>
					</div>
					<span class="text-xs font-mono font-semibold text-slate-700 dark:text-slate-300 shrink-0">{formatBytes(chat.bytes)}</span>
					<button
						type="button"
						disabled={chat.running || storageStore.running !== null}
						onclick={() => open(chat)}
						class="shrink-0 px-2.5 py-1 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 enabled:hover:border-violet-500/40 enabled:hover:text-violet-600 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
					>
						Clean up
					</button>
				</div>
			{/each}
		</div>
		{#if chats.length > PAGE}
			<button type="button" class="mt-1.5 text-2xs text-violet-600 dark:text-violet-400 hover:underline cursor-pointer" onclick={() => (showAll = !showAll)}>
				{showAll ? 'Show fewer' : `Show ${chats.length - PAGE} more`}
			</button>
		{/if}
	{/if}
</div>

<ChatCleanupDialog bind:isOpen={dialogOpen} chat={target} onDone={() => void load()} />

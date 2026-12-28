<script lang="ts">
	/**
	 * Cleaning up chats, in one dialog with one decision.
	 *
	 * Cleaning up is the default: it removes screenshots and tool output — most
	 * of a chat's weight — and keeps every message. Deleting is a single box to
	 * tick instead of a second option to compare: two side by side ("Shrink" and
	 * "Delete") left people unsure which they wanted. Internally the default is
	 * the `slim-old-chats` action.
	 *
	 * Works on a set of chats (an age and a project) or on one chat. Mapping:
	 * shrink → `slim-old-chats` (age 0 = all); delete by age → `delete-old-chats`;
	 * delete all → `delete-all-chats`, which also takes open chats and reclaims
	 * the space after. Deleting every chat asks for DELETE to be typed.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import type { CleanupActionId, CleanupEstimate, CleanupRequest, StorageChatEntry } from '$shared/types/storage';
	import { estimateCleanup, formatBytes, runCleanup, storageStore } from '$frontend/stores/features/storage.svelte';
	import CleanupConfirm from './CleanupConfirm.svelte';
	import { CHAT_EFFECTS, notifyResult } from './storage-copy';

	interface Props {
		isOpen: boolean;
		/** The project to start with; null starts on all projects. */
		projectId?: string | null;
		/** Lock the dialog to `projectId` (opened from a project). */
		lockProject?: boolean;
		/** Clean exactly this chat instead of a set. */
		chat?: StorageChatEntry | null;
		/** Called after a cleanup ran. */
		onDone?: () => void;
	}

	let { isOpen = $bindable(), projectId = null, lockProject = false, chat = null, onDone }: Props = $props();

	const AGE_OPTIONS = [7, 14, 30, 60, 90, 180, 365];

	let remove = $state(false);
	let age = $state<number | 'all'>(90);
	let where = $state<string | null>(null);
	let typed = $state('');
	let estimate = $state<CleanupEstimate | null>(null);
	let estimating = $state(false);
	let running = $state(false);

	$effect(() => {
		if (isOpen) {
			where = projectId;
			typed = '';
			remove = false;
		}
	});

	const request = $derived.by((): CleanupRequest => {
		if (chat) return { action: remove ? 'delete-old-chats' : 'slim-old-chats', sessionIds: [chat.id] };
		const action: CleanupActionId = !remove ? 'slim-old-chats' : age === 'all' ? 'delete-all-chats' : 'delete-old-chats';
		return { action, projectId: where, ...(action !== 'delete-all-chats' && { olderThanDays: age === 'all' ? 0 : age }) };
	});
	const needsTyping = $derived(request.action === 'delete-all-chats');
	const projects = $derived(storageStore.report?.projects ?? []);

	let seq = 0;
	$effect(() => {
		if (!isOpen || chat) return;
		const current = request;
		const mine = ++seq;
		estimating = true;
		estimateCleanup(current)
			.then(result => { if (mine === seq) estimate = result; })
			.catch(() => { if (mine === seq) estimate = null; })
			.finally(() => { if (mine === seq) estimating = false; });
	});

	const count = $derived(chat ? 1 : (estimate?.items ?? 0));
	const verb = $derived(remove ? 'Delete' : 'Clean up');
	const confirmText = $derived(chat ? verb : `${verb}${count > 0 ? ` ${count} chat${count === 1 ? '' : 's'}` : ''}`);
	const subject = $derived(chat ? `${chat.title?.trim() || 'Untitled chat'} · ${formatBytes(chat.bytes)}` : null);
	const blocked = $derived(estimating || count === 0 || (chat?.slimmed && !remove) || (needsTyping && typed.trim() !== 'DELETE'));

	async function run(): Promise<void> {
		if (blocked || running) return;
		running = true;
		try {
			notifyResult(remove ? 'Delete chats' : 'Clean up chats', await runCleanup(request));
			isOpen = false;
			onDone?.();
		} catch (error) {
			addNotification({ type: 'error', title: 'Chats', message: error instanceof Error ? error.message : 'Cleanup failed', duration: 6000 });
		} finally {
			running = false;
		}
	}

	const selectClass = 'w-full px-2 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer disabled:opacity-60';
</script>

<CleanupConfirm
	bind:isOpen
	title={chat ? 'Clean up chat' : 'Clean up chats'}
	{subject}
	effects={CHAT_EFFECTS[remove ? 'delete' : 'shrink']}
	{confirmText}
	danger={remove}
	disabled={blocked}
	busy={running}
	onConfirm={() => void run()}
>
	{#snippet options()}
		{#if !chat}
			<div class="grid grid-cols-2 gap-2">
				<label class="flex flex-col gap-1 text-xs font-medium text-slate-500">
					Chats
					<select bind:value={age} class={selectClass}>
						{#each AGE_OPTIONS as option (option)}
							<option value={option}>Unused {option} days</option>
						{/each}
						<option value="all">All chats</option>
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
		{/if}
		<label class="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
			<input type="checkbox" bind:checked={remove} class="w-4 h-4 accent-red-600 cursor-pointer" />
			Delete completely instead
		</label>
	{/snippet}
	{#snippet footnote()}
		{#if !chat}
			<div class="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-sm text-slate-700 dark:text-slate-300">
				{#if estimating}
					<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
					Counting…
				{:else if count === 0}
					No chats match.{needsTyping ? '' : ' Pinned chats are kept.'}
				{:else}
					{count} chat{count === 1 ? '' : 's'}{estimate && estimate.bytes > 0 ? ` · about ${formatBytes(estimate.bytes)}` : ''}{needsTyping ? '' : ' · pinned chats are kept'}
				{/if}
			</div>
		{:else if chat.slimmed && !remove}
			<p class="text-sm text-slate-500">Already cleaned up.</p>
		{/if}
		{#if needsTyping && count > 0}
			<label class="flex flex-col gap-1.5 text-sm text-red-600 dark:text-red-400">
				Type DELETE to delete every chat, open and pinned ones too.
				<input
					type="text"
					bind:value={typed}
					placeholder="DELETE"
					class="px-2 py-1.5 text-sm rounded-lg border border-red-500/40 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-red-500/20"
				/>
			</label>
		{/if}
	{/snippet}
</CleanupConfirm>

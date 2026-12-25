<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import ws from '$frontend/utils/ws';
	import type { SavedChatDraft, SavedChatDraftAttachmentInput } from '$shared/types/chat-composer';
	import { attachmentToSource, type FileAttachment } from '../composables/use-file-handling.svelte';

	interface Props {
		chatSessionId: string | null;
		text: string;
		attachments: FileAttachment[];
		editingDraftId?: string | null;
		hasComposerContent: boolean;
		canSave: boolean;
		canSend: boolean;
		isLoading: boolean;
		onOpenDraft: (draft: SavedChatDraft) => void;
		onClearComposer: () => void;
		onSendDraft: (draft: SavedChatDraft) => Promise<boolean>;
	}

	let { chatSessionId, text, attachments, editingDraftId = $bindable(null), hasComposerContent, canSave, canSend, isLoading, onOpenDraft, onClearComposer, onSendDraft }: Props = $props();

	let drafts = $state<SavedChatDraft[]>([]);
	let sentDraftIds = $state<string[]>([]);
	let isOpen = $state(false);
	let loading = $state(false);
	let saving = $state(false);
	let runningDraftId = $state<string | null>(null);
	let movingDraftId = $state<string | null>(null);
	let deletingDraftId = $state<string | null>(null);
	let error = $state('');
	let loadGeneration = 0;

	$effect(() => {
		const sessionId = chatSessionId;
		const generation = ++loadGeneration;
		drafts = [];
		isOpen = false;
		loading = false;
		editingDraftId = null;
		error = '';
		if (!sessionId) {
			isOpen = false;
			return;
		}
		void refresh(sessionId, generation);
	});

	async function refresh(sessionId: string, generation = ++loadGeneration): Promise<void> {
		loading = true;
		error = '';
		try {
			const result = await ws.http('chat:saved-drafts-list', { chatSessionId: sessionId });
			if (generation === loadGeneration && sessionId === chatSessionId) drafts = result;
		} catch (cause) {
			if (generation === loadGeneration) error = cause instanceof Error ? cause.message : 'Could not load saved drafts.';
		} finally {
			if (generation === loadGeneration) loading = false;
		}
	}

	function draftTitle(): string {
		const line = text.split(/\r?\n/).map(value => value.trim()).find(Boolean);
		if (line) return line.slice(0, 120);
		if (attachments.length === 1) return attachments[0]?.name.slice(0, 120) ?? 'Saved draft';
		return `${attachments.length} attachments`;
	}

	function serializeAttachments(files: FileAttachment[]): SavedChatDraftAttachmentInput[] {
		return files.map(file => {
			const source = attachmentToSource(file);
			if (!source) throw new Error(`Attachment "${file.name}" is still preparing. Try again when it is ready.`);
			return {
				id: file.id,
				fileName: source.fileName,
				mediaType: source.mediaType,
				...(source.size !== undefined ? { size: source.size } : {}),
				...(source.blob ? { blob: source.blob } : source.data !== undefined ? { base64: source.data } : {}),
				...(file.context ? { context: file.context } : {})
			};
		});
	}

	export async function saveCurrentDraft(): Promise<void> {
		const sessionId = chatSessionId;
		if (!sessionId || !canSave || saving) return;
		const textToSave = text;
		const attachmentIds = attachments.map(attachment => attachment.id).join('\0');
		const editingId = editingDraftId;
		saving = true;
		error = '';
		try {
			const saved = await ws.http('chat:saved-draft-save', {
				chatSessionId: sessionId,
				...(editingId ? { id: editingId } : {}),
				title: draftTitle(),
				text: textToSave,
				attachments: serializeAttachments(attachments)
			});
			if (sessionId !== chatSessionId) return;
			drafts = editingId
				? drafts.map(draft => draft.id === saved.id ? saved : draft)
				: [saved, ...drafts.map(draft => ({ ...draft, position: draft.position + 1 }))];
			if (editingId) sentDraftIds = sentDraftIds.filter(id => id !== saved.id);
			editingDraftId = null;
			if (text === textToSave && attachments.map(attachment => attachment.id).join('\0') === attachmentIds) onClearComposer();
			isOpen = true;
			void refresh(sessionId);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Could not save this draft.';
			isOpen = true;
		} finally {
			saving = false;
		}
	}

	function cancelDraftEdit(): void {
		if (!editingDraftId) return;
		editingDraftId = null;
		error = '';
		onClearComposer();
		isOpen = true;
		if (chatSessionId) void refresh(chatSessionId);
	}

	function openDraft(draft: SavedChatDraft): void {
		if (hasComposerContent) {
			error = 'Save or clear the current message before opening a saved draft.';
			isOpen = true;
			return;
		}
		error = '';
		editingDraftId = draft.id;
		isOpen = false;
		onOpenDraft(draft);
	}

	async function runDraft(draft: SavedChatDraft): Promise<void> {
		if (!canSend || runningDraftId || sentDraftIds.includes(draft.id)) return;
		runningDraftId = draft.id;
		error = '';
		try {
			const started = await onSendDraft(draft);
			if (started) {
				sentDraftIds = [...sentDraftIds, draft.id];
			} else {
				error = 'Could not start this draft. Check that the chat is idle and the draft has text or an available attachment.';
				isOpen = true;
			}
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Could not run this saved draft.';
			isOpen = true;
		} finally {
			runningDraftId = null;
		}
	}

	async function moveDraft(draft: SavedChatDraft, direction: 'up' | 'down'): Promise<void> {
		const sessionId = chatSessionId;
		if (!sessionId || movingDraftId || deletingDraftId) return;
		movingDraftId = draft.id;
		error = '';
		try {
			const updated = await ws.http('chat:saved-draft-move', { chatSessionId: sessionId, id: draft.id, direction });
			if (sessionId === chatSessionId) drafts = updated;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Could not reorder saved drafts.';
		} finally {
			movingDraftId = null;
		}
	}

	async function deleteDraft(draft: SavedChatDraft): Promise<void> {
		const sessionId = chatSessionId;
		if (!sessionId || deletingDraftId || movingDraftId) return;
		deletingDraftId = draft.id;
		error = '';
		try {
			const result = await ws.http('chat:saved-draft-delete', { chatSessionId: sessionId, id: draft.id });
			if (sessionId === chatSessionId && result.deleted) {
				drafts = drafts.filter(item => item.id !== draft.id);
				sentDraftIds = sentDraftIds.filter(id => id !== draft.id);
				if (editingDraftId === draft.id) editingDraftId = null;
			}
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Could not delete this saved draft.';
		} finally {
			deletingDraftId = null;
		}
	}
</script>

{#if chatSessionId}
	<div class="mt-1">
		<div class="flex flex-wrap items-center justify-end gap-2 pr-2">
			{#if editingDraftId && hasComposerContent && canSave && !saving}
				<span class="ml-2 mr-auto inline-flex items-center gap-1.5 px-2 py-0.5 text-xs text-slate-500 dark:text-slate-400">
					Press <kbd class="rounded border border-slate-300 bg-slate-50 px-1 py-0.5 text-[10px] font-semibold leading-none text-slate-600 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300">Enter</kbd> to save
				</span>
			{/if}
			<button type="button" onclick={() => { isOpen = !isOpen; if (isOpen && chatSessionId) void refresh(chatSessionId); }} aria-expanded={isOpen} class="inline-flex h-6 items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-semibold text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200 cursor-pointer">
				<Icon name={isOpen ? 'lucide:chevron-down' : 'lucide:bookmark'} class="h-3.5 w-3.5" />Saved drafts
				{#if drafts.length > 0}<span class="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-slate-200 px-1 text-[10px] font-bold leading-none text-slate-700 dark:bg-slate-700 dark:text-slate-200">{drafts.length}</span>{/if}
			</button>
			{#if canSave && (hasComposerContent || editingDraftId)}
				<button type="button" onclick={() => editingDraftId ? cancelDraftEdit() : void saveCurrentDraft()} disabled={saving || (!editingDraftId && !hasComposerContent)} aria-label={saving ? 'Saving draft' : editingDraftId ? 'Cancel draft edit' : 'Save draft'} title={saving ? 'Saving draft' : editingDraftId ? 'Cancel draft edit' : 'Save draft'} class="relative right-2 inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 {editingDraftId ? 'text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-700' : 'text-violet-700 hover:bg-violet-500/10 dark:text-violet-300'}">
					<Icon name={saving ? 'lucide:loader-circle' : editingDraftId ? 'lucide:x' : 'lucide:save'} class="h-3.5 w-3.5 {saving ? 'animate-spin' : ''}" />
				</button>
			{/if}
		</div>

		{#if isOpen}
			<section class="mt-1 border-t border-slate-200 px-3 pb-1 pt-1.5 dark:border-slate-700/60" aria-label="Saved drafts for this chat">
				{#if error}<p class="mb-2 rounded-md bg-red-500/10 px-2.5 py-2 text-xs text-red-600 dark:text-red-400" role="alert">{error}</p>{/if}
				{#if loading}
					<div class="py-4 text-center text-xs text-slate-500 dark:text-slate-400" role="status"><Icon name="lucide:loader-circle" class="mr-1.5 inline h-3.5 w-3.5 animate-spin" />Loading saved drafts…</div>
				{:else if drafts.length === 0}
					<p class="py-3 text-center text-xs text-slate-500 dark:text-slate-400">No saved drafts yet.</p>
				{:else}
					<div class="max-h-56 divide-y divide-slate-200 overflow-y-auto dark:divide-slate-700/60">
						{#each drafts as draft, index (draft.id)}
							<div class="flex items-center gap-2 py-1 first:pt-0 last:pb-0">
								<div class="min-w-0 flex-1 pl-1.5">
									<div class="flex min-w-0 items-center gap-1.5">
										<p class="truncate text-xs font-semibold text-slate-800 dark:text-slate-100 {sentDraftIds.includes(draft.id) ? 'line-through opacity-50' : ''}" title={draft.title}>{draft.title}</p>
										{#if editingDraftId === draft.id}<span class="shrink-0 rounded bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 dark:text-violet-300">Editing</span>{/if}
									</div>
								</div>
								<div class="flex shrink-0 items-center gap-0.5">
									<button type="button" onclick={() => openDraft(draft)} disabled={hasComposerContent || saving} aria-label={`Open draft ${draft.title}`} title={hasComposerContent ? 'Save or clear the composer first' : 'Open in composer'} class="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-700 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"><Icon name="lucide:pencil" class="h-3.5 w-3.5" /></button>
									<button type="button" onclick={() => void runDraft(draft)} disabled={!canSend || runningDraftId !== null || sentDraftIds.includes(draft.id)} aria-label={sentDraftIds.includes(draft.id) ? `Draft ${draft.title} sent` : isLoading ? `Queue draft ${draft.title}` : `Send draft ${draft.title}`} title={sentDraftIds.includes(draft.id) ? 'Already sent' : runningDraftId === draft.id ? 'Sending…' : isLoading ? 'Queue after current response' : canSend ? 'Send now' : 'Available when chat is ready'} class="inline-flex h-6 w-6 items-center justify-center rounded text-violet-700 hover:bg-violet-500/10 dark:text-violet-300 cursor-pointer disabled:cursor-not-allowed disabled:opacity-45">
										<Icon name={runningDraftId === draft.id ? 'lucide:loader-circle' : isLoading ? 'lucide:list-plus' : 'lucide:send-horizontal'} class="h-3.5 w-3.5 {runningDraftId === draft.id ? 'animate-spin' : ''}" />
									</button>
									<button type="button" onclick={() => void moveDraft(draft, 'up')} disabled={index === 0 || movingDraftId !== null || deletingDraftId !== null} aria-label={`Move ${draft.title} up`} class="inline-flex h-6 w-6 items-center justify-center rounded text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-700 cursor-pointer disabled:cursor-not-allowed disabled:opacity-35"><Icon name="lucide:arrow-up" class="h-3.5 w-3.5" /></button>
									<button type="button" onclick={() => void moveDraft(draft, 'down')} disabled={index === drafts.length - 1 || movingDraftId !== null || deletingDraftId !== null} aria-label={`Move ${draft.title} down`} class="inline-flex h-6 w-6 items-center justify-center rounded text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-700 cursor-pointer disabled:cursor-not-allowed disabled:opacity-35"><Icon name="lucide:arrow-down" class="h-3.5 w-3.5" /></button>
									<button type="button" onclick={() => void deleteDraft(draft)} disabled={deletingDraftId !== null || movingDraftId !== null} aria-label={`Delete ${draft.title}`} class="inline-flex h-6 w-6 items-center justify-center rounded text-slate-500 hover:bg-red-500/10 hover:text-red-600 dark:text-slate-400 dark:hover:text-red-400 cursor-pointer disabled:cursor-not-allowed disabled:opacity-35"><Icon name={deletingDraftId === draft.id ? 'lucide:loader-circle' : 'lucide:trash-2'} class="h-3.5 w-3.5 {deletingDraftId === draft.id ? 'animate-spin' : ''}" /></button>
								</div>
							</div>
						{/each}
					</div>
				{/if}
			</section>
		{/if}
	</div>
{/if}

<script lang="ts">
	import Button from '$frontend/components/common/display/Button.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import ViewHeader from '$frontend/components/common/overlay/ViewHeader.svelte';
	import Tabs from '$frontend/components/common/display/Tabs.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import NotesSidebar from './NotesSidebar.svelte';
	import NotesBoard from './NotesBoard.svelte';
	import NotesScopeSwitch from './NotesScopeSwitch.svelte';
	import NoteEditor from './NoteEditor.svelte';
	import NoteDeleteDialog from './NoteDeleteDialog.svelte';
	import NewCollectionDialog from './NewCollectionDialog.svelte';
	import {
		exitSelection,
		flushNoteSave,
		notesState,
		selectNote,
		setTab,
		type NotesTab
	} from '$frontend/stores/features/notes.svelte';
	import { isClosed } from '$shared/utils/note-tasks';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
	}

	let { isOpen = $bindable(), onClose }: Props = $props();

	const isPhone = $derived(viewport.isPhone);
	const onBoard = $derived(notesState.tab === 'tasks');
	const isOpenNote = $derived(notesState.currentNoteId !== null);
	/** The list and the note share the window only where there is room for both. */
	const fullEditor = $derived(isOpenNote && (onBoard || isPhone));
	const openTasks = $derived(notesState.notes.filter((n) => n.status !== null && !isClosed(n.status)).length);

	const TABS = $derived<{ id: NotesTab; label: string; icon: IconName; count?: number }[]>([
		{ id: 'notes', label: 'Notes', icon: 'lucide:sticky-note' },
		{ id: 'tasks', label: 'Tasks', icon: 'lucide:square-kanban', count: openTasks }
	]);

	// Closing mid-debounce would drop the last few seconds of typing, which is
	// the one thing removing the Save button must not cost.
	function handleClose(): void {
		void flushNoteSave();
		exitSelection();
		onClose();
	}

	/** Escape stops picking before it closes the window. */
	function handleKeydown(event: KeyboardEvent): void {
		if (event.key !== 'Escape' || !notesState.selecting) return;
		event.preventDefault();
		event.stopPropagation();
		exitSelection();
	}
</script>

<Modal
	bind:isOpen
	onClose={handleClose}
	bare
	mobileFullscreen
	onBack={fullEditor ? () => selectNote(null) : undefined}
	frame="page"
	className="bg-slate-50! dark:bg-slate-950!"
>
	{#snippet children()}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div class="flex flex-col flex-1 min-h-0" onkeydown={handleKeydown}>
			<!-- An open note is a page of its own on a phone, and on the board. -->
			{#if fullEditor && isPhone}
				<ViewHeader title={onBoard ? 'Task' : 'Note'} />
			{:else}
				<!-- Across the whole window, not inside the sidebar: the board has no
				     sidebar, and the tabs must not move when switching to it. -->
				<ViewHeader title="Notes & Tasks" titleHidden={isPhone} icon="lucide:sticky-note">
					<Tabs tabs={TABS} active={notesState.tab} onChange={setTab} label="Notes and tasks" />
					{#if !isPhone}
						<div class="w-60 min-w-0 ml-auto"><NotesScopeSwitch /></div>
					{/if}
				</ViewHeader>
			{/if}

			<!-- Below the tabs on a phone, in the same place in both of them. -->
			{#if isPhone && !fullEditor}
				<div class="px-3 py-2 shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800"><NotesScopeSwitch /></div>
			{/if}

			{#if fullEditor}
				{#if !isPhone}
					<div class="flex items-center px-3 pt-2 shrink-0">
						<Button variant="ghost" size="sm" class="gap-1.5" onclick={() => selectNote(null)}>
							<Icon name="lucide:arrow-left" class="w-4 h-4" />
							Back to board
						</Button>
					</div>
				{/if}
				<div class="flex-1 min-h-0"><NoteEditor /></div>
			{:else if onBoard}
				<div class="flex-1 min-h-0"><NotesBoard /></div>
			{:else if isPhone}
				<div class="flex-1 min-h-0"><NotesSidebar /></div>
			{:else}
				<div class="flex flex-1 min-h-0">
					<aside class="w-72 shrink-0 border-r border-slate-200 dark:border-slate-800"><NotesSidebar /></aside>
					<main class="flex-1 min-w-0 overflow-hidden"><NoteEditor /></main>
				</div>
			{/if}
		</div>
	{/snippet}
</Modal>

<NoteDeleteDialog />
<NewCollectionDialog />

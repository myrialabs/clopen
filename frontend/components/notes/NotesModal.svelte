<script lang="ts">
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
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

	let windowWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1024);
	const isMobile = $derived(windowWidth < 768);
	const onBoard = $derived(notesState.tab === 'tasks');
	const isOpenNote = $derived(notesState.currentNoteId !== null);
	/** The list and the note share the window only where there is room for both. */
	const fullEditor = $derived(isOpenNote && (onBoard || isMobile));
	const openTasks = $derived(notesState.notes.filter((n) => n.status !== null && !isClosed(n.status)).length);

	const TABS: { id: NotesTab; label: string; icon: IconName }[] = [
		{ id: 'notes', label: 'Notes', icon: 'lucide:sticky-note' },
		{ id: 'tasks', label: 'Tasks', icon: 'lucide:square-kanban' }
	];

	const HEADER_BUTTON =
		'flex items-center justify-center w-9 h-9 shrink-0 bg-transparent border-none rounded-lg text-slate-500 cursor-pointer transition-all duration-150 hover:bg-violet-500/10';

	function handleResize(): void {
		windowWidth = window.innerWidth;
	}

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

<svelte:window onresize={handleResize} />

<Modal
	bind:isOpen
	onClose={handleClose}
	bare
	mobileFullscreen
	ariaLabelledBy="notes-title"
	className="flex flex-col w-full max-w-6xl h-[85dvh] max-h-[900px] bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-[0_25px_50px_-12px_rgba(0,0,0,0.25)] dark:shadow-[0_25px_50px_-12px_rgba(0,0,0,0.5)]"
>
	{#snippet children()}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div class="flex flex-col flex-1 min-h-0" onkeydown={handleKeydown}>
			<!-- Across the whole window, not inside the sidebar: the board has no
			     sidebar, and the tabs must not move when switching to it. -->
			<header class="flex items-center gap-2 py-1.5 pl-2 pr-2 md:pl-4 shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
				<h2 id="notes-title" class="sr-only">Notes &amp; Tasks</h2>
				<div class="flex items-center gap-1" role="tablist" aria-label="Notes and tasks">
					{#each TABS as tab (tab.id)}
						<button
							type="button"
							role="tab"
							aria-selected={notesState.tab === tab.id}
							onclick={() => setTab(tab.id)}
							class="flex items-center gap-1.5 h-9 px-3 rounded-lg text-sm font-semibold transition-colors {notesState.tab === tab.id
								? 'bg-violet-500/10 text-violet-700 dark:text-violet-300'
								: 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800/60'}"
						>
							<Icon name={tab.icon} class="w-4 h-4" />
							{tab.label}
							{#if tab.id === 'tasks' && openTasks > 0}
								<span class="text-[11px] font-medium opacity-70" title="{openTasks} not done yet">{openTasks}</span>
							{/if}
						</button>
					{/each}
				</div>
				<span class="flex-1"></span>
				{#if !isMobile}
					<div class="w-60 shrink-0"><NotesScopeSwitch /></div>
				{/if}
				<button type="button" class={HEADER_BUTTON} onclick={handleClose} title="Close" aria-label="Close">
					<Icon name="lucide:x" class="w-5 h-5" />
				</button>
			</header>

			<!-- Below the tabs on a phone, in the same place in both of them. -->
			{#if isMobile}
				<div class="px-3 py-2 shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800"><NotesScopeSwitch /></div>
			{/if}

			{#if fullEditor}
				<div class="flex items-center px-3 pt-2 shrink-0">
					<button
						type="button"
						onclick={() => selectNote(null)}
						class="flex items-center gap-1.5 h-8 px-2 -ml-1 rounded-md text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-violet-500/10 hover:text-violet-600 transition-colors"
					>
						<Icon name="lucide:arrow-left" class="w-4 h-4" />
						{onBoard ? 'Back to board' : 'Back to notes'}
					</button>
				</div>
				<div class="flex-1 min-h-0"><NoteEditor /></div>
			{:else if onBoard}
				<div class="flex-1 min-h-0"><NotesBoard /></div>
			{:else if isMobile}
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

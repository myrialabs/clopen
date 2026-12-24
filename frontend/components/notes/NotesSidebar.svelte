<script lang="ts">
	/**
	 * The notes sidebar: collections, and the notes inside them.
	 *
	 * Its bar is the one the board has, so switching tabs moves nothing.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import RowActions from '$frontend/components/common/overlay/RowActions.svelte';
	import NoteCheckMark from './NoteCheckMark.svelte';
	import NotesListToolbar, { TOOLBAR_BUTTON } from './NotesListToolbar.svelte';
	import NotesSelectionBar from './NotesSelectionBar.svelte';
	import { rowContextMenu } from '$frontend/stores/ui/row-menu.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import {
		notesState,
		activateRow,
		createNote,
		noteTitle,
		notesOf,
		plainText,
		renameCollection,
		deleteCollection,
		selectedNotes,
		shownNotes,
		toggleCollection
	} from '$frontend/stores/features/notes.svelte';
	import { attempt, collectionActions, menuTitle, noteActions } from '$frontend/services/notes/note-actions';
	import { checklistProgress } from '$shared/utils/note-content';
	import type { NoteCollection, NoteWithImages } from '$shared/types/database/schema';
	import { dragLeaveList, dragOverList, dropCollection, dropNotes, endDrag, noteDrag, startCollectionDrag, startNoteDrag } from './note-drag.svelte';

	const query = $derived(notesState.search.trim());

	/** The first words of the note, or what it holds instead of words. */
	function snippet(note: NoteWithImages): string {
		const text = plainText(note);
		if (text) return text.slice(0, 80);
		return note.images.length > 0
			? `${note.images.length} ${note.images.length === 1 ? 'image' : 'images'}`
			: 'Empty note';
	}

	// While searching, a collection with no match is noise rather than structure.
	const visibleCollections = $derived(
		notesState.collections.filter((c) => !query || shownNotes(c.id).length > 0)
	);

	// Only the project scope needs one; global notes exist without any project.
	const needsProject = $derived(notesState.scope === 'project' && !projectState.currentProject);

	let renameTarget = $state<NoteCollection | null>(null);
	let renameName = $state('');
	let deleteTarget = $state<NoteCollection | null>(null);

	const deleteMessage = $derived.by(() => {
		if (!deleteTarget) return '';
		const inside = notesState.notes.filter((n) => n.collection_id === deleteTarget?.id);
		if (inside.length === 0) return `"${deleteTarget.name}" is empty and will be deleted.`;
		// Its tasks are on another tab, so they have to be named here.
		const tasks = inside.filter((n) => n.status !== null).length;
		const parts = [
			...(inside.length > tasks ? [`${inside.length - tasks} note(s)`] : []),
			...(tasks > 0 ? [`${tasks} task(s)`] : [])
		];
		return `"${deleteTarget.name}" and the ${parts.join(' and ')} inside it will be deleted, along with every attached image. This cannot be undone.`;
	});

	const menuOf = (collection: NoteCollection) =>
		collectionActions(collection, {
			add: () => void attempt(() => createNote(collection.id), 'Failed to create note'),
			rename: () => {
				renameTarget = collection;
				renameName = collection.name;
			},
			remove: () => (deleteTarget = collection)
		});

	const isSelected = (note: NoteWithImages) => notesState.selecting && notesState.selectedIds.includes(note.id);
	/** Acting on one of a selection acts on all of it. */
	const targets = (note: NoteWithImages) => (isSelected(note) ? selectedNotes() : [note]);
</script>

<div class="flex flex-col h-full min-h-0 bg-white dark:bg-slate-900">
	<!-- Adding a note belongs to a collection row, so what is here acts on the
	     list as a whole. -->
	<NotesListToolbar noun="notes">
		{#snippet actions()}
			<button
				type="button"
				class="{TOOLBAR_BUTTON} w-8"
				onclick={() => (notesState.newCollection = { noteIds: [] })}
				disabled={needsProject}
				aria-label="New collection"
				title="New collection"
			>
				<Icon name="lucide:folder-plus" class="w-3.5 h-3.5" />
			</button>
		{/snippet}
	</NotesListToolbar>

	<div class="@container flex-1 min-h-0 overflow-y-auto p-2 flex flex-col gap-1">
		{#if notesState.isLoading && notesState.collections.length === 0}
			<div class="flex items-center justify-center py-10">
				<Icon name="lucide:loader-circle" class="w-5 h-5 animate-spin text-slate-400" />
			</div>
		{:else if needsProject}
			<div class="flex flex-col items-center gap-2 py-8 px-3 text-center text-slate-500 dark:text-slate-400">
				<Icon name="lucide:folder-git-2" class="w-8 h-8 opacity-40" />
				<span class="text-xs">Open a project to keep notes in it</span>
			</div>
		{:else if visibleCollections.length === 0}
			<div class="flex flex-col items-center gap-2 py-8 px-3 text-center text-slate-500 dark:text-slate-400">
				<Icon name="lucide:sticky-note" class="w-8 h-8 opacity-40" />
				<span class="text-xs">{query ? 'No notes match that search' : 'No notes yet'}</span>
				{#if !query}
					<button
						type="button"
						class="text-xs text-violet-600 hover:text-violet-700 dark:text-violet-400 underline"
						onclick={() => void attempt(() => createNote(), 'Failed to create note')}
					>
						Write your first note
					</button>
				{/if}
			</div>
		{:else}
			{#each visibleCollections as collection (collection.id)}
				{@const notes = shownNotes(collection.id)}
				{@const isCollapsed = notesState.collapsed[collection.id] && !query}
				{@const isOver = noteDrag.list === collection.id}
				<div
					role="group"
					data-drag-whole
					aria-label={collection.name}
					class="relative flex flex-col rounded-lg {isOver && noteDrag.kind === 'note' && !noteDrag.overId ? 'ring-1 ring-inset ring-violet-400/60 bg-violet-500/5' : ''}
						{noteDrag.kind === 'collection' && noteDrag.ids.includes(collection.id) ? 'opacity-40' : ''}"
					ondragover={(event) => dragOverList(event, collection.id)}
					ondragleave={dragLeaveList}
					ondrop={(event) => {
						if (noteDrag.kind === 'collection') dropCollection(event, collection.id);
						else dropNotes(event, { collectionId: collection.id }, notesOf(collection.id).map((n) => n.id), undefined);
					}}
				>
					{#if isOver && noteDrag.kind === 'collection' && !noteDrag.ids.includes(collection.id)}
						<span class="absolute inset-x-0 z-10 h-0.5 rounded bg-violet-500 pointer-events-none {noteDrag.below ? '-bottom-[3px]' : '-top-[3px]'}"></span>
					{/if}
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div
						draggable="true"
						ondragstart={(event) => startCollectionDrag(event, collection.id, collection.name)}
						ondragend={endDrag}
						oncontextmenu={(event) => rowContextMenu(event, menuOf(collection), collection.name)}
						class="flex items-center gap-0.5 pr-2 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60"
					>
						<button
							type="button"
							onclick={() => toggleCollection(collection.id)}
							aria-expanded={!isCollapsed}
							class="flex-1 min-w-0 flex items-center gap-1.5 px-1.5 py-1.5 text-left"
						>
							<Icon
								name={isCollapsed ? 'lucide:chevron-right' : 'lucide:chevron-down'}
								class="w-3.5 h-3.5 shrink-0 text-slate-400"
							/>
							<span class="flex-1 min-w-0 truncate text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
								{collection.name}
							</span>
							<span class="shrink-0 text-[11px] text-slate-400 dark:text-slate-500">{notes.length}</span>
						</button>
						<RowActions actions={menuOf(collection)} title={collection.name} />
					</div>

					{#if !isCollapsed}
						{#each notes as note (note.id)}
							{@const isOpen = notesState.currentNoteId === note.id && !notesState.selecting}
							{@const progress = checklistProgress(note.content)}
							<div
								role="group"
								aria-label={noteTitle(note)}
								data-note-id={note.id}
								draggable="true"
								ondragstart={(event) => startNoteDrag(event, note)}
								ondragend={endDrag}
								oncontextmenu={(event) => rowContextMenu(event, noteActions(targets(note)), menuTitle(targets(note)))}
								class="relative rounded-lg transition-colors {isOpen || isSelected(note)
									? 'bg-violet-500/10'
									: 'hover:bg-slate-100 dark:hover:bg-slate-800/60'} {noteDrag.ids.includes(note.id) ? 'opacity-40' : ''}"
							>
								{#if noteDrag.kind === 'note' && noteDrag.overId === note.id && !noteDrag.ids.includes(note.id)}
									<span class="absolute inset-x-1 z-10 h-0.5 rounded bg-violet-500 pointer-events-none {noteDrag.below ? '-bottom-px' : '-top-px'}"></span>
								{/if}
								<button
									type="button"
									onclick={(event) => activateRow(event, note.id)}
									aria-pressed={notesState.selecting ? isSelected(note) : undefined}
									class="w-full flex items-center gap-2.5 text-left pl-3 pr-9 py-2"
								>
									{#if notesState.selecting}<NoteCheckMark checked={isSelected(note)} />{/if}
									<span class="flex-1 min-w-0">
										<span
											class="flex items-center gap-1.5 text-sm font-medium {isOpen
												? 'text-violet-700 dark:text-violet-300'
												: 'text-slate-800 dark:text-slate-100'}"
										>
											<span class="truncate">{noteTitle(note)}</span>
											{#if note.pinned}<Icon name="lucide:pin" class="w-3 h-3 shrink-0 text-amber-500" />{/if}
										</span>
										<!-- No timestamp here: the editor header carries it for the
										     note being read. -->
										<span class="block text-xs text-slate-500 dark:text-slate-400 truncate">{progress ? `${progress.done}/${progress.total} · ` : ''}{snippet(note)}</span>
									</span>
								</button>
								{#if !notesState.selecting}
									<!-- Always visible: what is hidden behind hover cannot be
									     reached by touch. -->
									<span class="absolute right-2 top-1/2 -translate-y-1/2">
										<RowActions actions={noteActions([note])} title={noteTitle(note)} />
									</span>
								{/if}
							</div>
						{:else}
							<div class="pl-8 py-1.5 text-xs text-slate-400 dark:text-slate-500">No notes here</div>
						{/each}
					{/if}
				</div>
			{/each}
		{/if}
	</div>

	{#if notesState.selecting}
		<NotesSelectionBar />
	{/if}
</div>

<Dialog
	isOpen={renameTarget !== null}
	onClose={() => (renameTarget = null)}
	title="Rename collection"
	bind:inputValue={renameName}
	inputPlaceholder="Collection name"
	confirmText="Rename"
	onConfirm={(value) => {
		const target = renameTarget;
		const name = (value ?? '').trim();
		renameTarget = null;
		if (target && name) void attempt(() => renameCollection(target.id, name), 'Failed to rename collection');
	}}
/>

<Dialog
	isOpen={deleteTarget !== null}
	onClose={() => (deleteTarget = null)}
	title="Delete collection"
	type="warning"
	message={deleteMessage}
	confirmText="Delete"
	onConfirm={() => {
		const target = deleteTarget;
		deleteTarget = null;
		if (target) void attempt(() => deleteCollection(target.id), 'Failed to delete collection');
	}}
/>

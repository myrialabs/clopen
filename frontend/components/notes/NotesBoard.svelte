<!--
  The task board: the project's own columns, tasks from every collection of
  the scope.

  Columns share the width while they fit and scroll sideways once they don't. On
  a phone one fills most of the screen, with the next peeking in to say there is
  more; the ⋯ menu moves a task there, since a touchscreen has no native drag.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import RowActions from '$frontend/components/common/overlay/RowActions.svelte';
	import ColumnDialogs from './ColumnDialogs.svelte';
	import NotesListToolbar, { TOOLBAR_BUTTON, TOOLBAR_CONTROL } from './NotesListToolbar.svelte';
	import NotesSelectionBar from './NotesSelectionBar.svelte';
	import TaskCard from './TaskCard.svelte';
	import { rowContextMenu } from '$frontend/stores/ui/row-menu.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import {
		createTask,
		DONE_SHOWN,
		matchingTasks,
		notesState,
		requestDeleteNotes,
		shownTasks,
		tasksOf
	} from '$frontend/stores/features/notes.svelte';
	import { attempt, COLUMN_TONES, columnActions, columnRules, STATUS_ICONS } from '$frontend/services/notes/note-actions';
	import { toggleId } from '$frontend/utils/project-list';
	import { isClosed } from '$shared/utils/note-tasks';
	import type { NoteColumn } from '$shared/types/database/schema';
	import { dragLeaveList, dragOverList, dropColumn, dropNotes, endDrag, noteDrag, startColumnDrag } from './note-drag.svelte';

	const NEW_COLLECTION = 'new';

	const needsProject = $derived(notesState.scope === 'project' && !projectState.currentProject);
	const collectionNames = $derived(new Map(notesState.collections.map((c) => [c.id, c.name])));
	const showsCollection = $derived(!notesState.boardCollectionId && notesState.collections.length > 1);
	const filtered = $derived(notesState.search.trim() !== '' || notesState.boardCollectionId !== null);

	const drafts = $state<Record<string, string>>({});
	let editing = $state<NoteColumn | 'new' | null>(null);
	let deleting = $state<NoteColumn | null>(null);

	function add(columnId: string): void {
		const title = (drafts[columnId] ?? '').trim();
		if (!title) return;
		drafts[columnId] = '';
		void attempt(async () => {
			try {
				await createTask(title, columnId);
			} catch (error) {
				// Hand the words back, unless something new is being typed already.
				drafts[columnId] ||= title;
				throw error;
			}
		}, 'Could not add the task');
	}

	function filterBy(select: HTMLSelectElement): void {
		if (select.value === NEW_COLLECTION) {
			select.value = notesState.boardCollectionId ?? '';
			notesState.newCollection = { noteIds: [], showOnBoard: true };
			return;
		}
		notesState.boardCollectionId = select.value || null;
	}

	const menuOf = (column: NoteColumn) =>
		columnActions(column, {
			edit: () => (editing = column),
			// What a search or a filter hides is not what the user is looking at.
			clear: () => requestDeleteNotes(matchingTasks(column.id).map((n) => n.id)),
			remove: () => (deleting = column)
		});
</script>

<div class="flex flex-col h-full min-h-0">
	<NotesListToolbar noun="tasks">
		{#snippet filter()}
			<select
				value={notesState.boardCollectionId ?? ''}
				onchange={(event) => filterBy(event.currentTarget)}
				disabled={needsProject}
				aria-label="Collection to show"
				title="Collection to show"
				class="{TOOLBAR_CONTROL} w-32 md:w-40 px-2 cursor-pointer"
			>
				<option value="">All collections</option>
				{#each notesState.collections as collection (collection.id)}
					<option value={collection.id}>{collection.name}</option>
				{/each}
				<option value={NEW_COLLECTION}>+ New collection…</option>
			</select>
		{/snippet}
		{#snippet actions()}
			<button
				type="button"
				onclick={() => (editing = 'new')}
				disabled={needsProject}
				aria-label="Add column"
				title="Add column"
				class="{TOOLBAR_BUTTON} w-8 md:w-auto md:px-2.5 md:ml-auto"
			>
				<Icon name="lucide:columns-3" class="w-3.5 h-3.5 md:hidden" />
				<Icon name="lucide:plus" class="w-3.5 h-3.5 max-md:hidden" />
				<span class="max-md:hidden">Add column</span>
			</button>
		{/snippet}
	</NotesListToolbar>

	{#if needsProject}
		<div class="flex-1 flex flex-col items-center justify-center gap-2 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
			<Icon name="lucide:folder-git-2" class="w-10 h-10 opacity-30" />
			Open a project to keep tasks in it
		</div>
	{:else if notesState.columns.length === 0}
		<div class="flex-1 flex items-center justify-center text-sm text-slate-500 dark:text-slate-400">
			{#if notesState.error}
				Could not load the board
			{:else}
				<Icon name="lucide:loader-circle" class="w-5 h-5 animate-spin text-slate-400" />
			{/if}
		</div>
	{:else}
		<div class="flex-1 min-h-0 flex gap-3 p-3 overflow-x-auto overflow-y-hidden max-md:snap-x max-md:snap-mandatory">
			{#each notesState.columns as column (column.id)}
				{@const all = matchingTasks(column.id)}
				{@const isOver = noteDrag.list === column.id}
				{@const rules = columnRules(column)}
				{@const expanded = notesState.expandedColumns.includes(column.id)}
				<section
					aria-label={column.name}
					data-column-id={column.id}
					data-drag-whole
					ondragover={(event) => dragOverList(event, column.id)}
					ondragleave={dragLeaveList}
					ondrop={(event) => {
						if (noteDrag.kind === 'column') dropColumn(event, column.id);
						else dropNotes(event, { columnId: column.id }, tasksOf(column.id).map((n) => n.id), null);
					}}
					class="relative flex flex-col min-h-0 max-md:w-[85%] max-md:shrink-0 max-md:snap-center md:flex-1 md:min-w-64 rounded-xl border transition-colors {isOver && noteDrag.kind === 'note'
						? 'border-violet-400 bg-violet-500/5'
						: 'border-slate-200 dark:border-slate-800 bg-slate-100/70 dark:bg-slate-900/40'}
						{noteDrag.kind === 'column' && noteDrag.ids.includes(column.id) ? 'opacity-40' : ''}"
				>
					{#if isOver && noteDrag.kind === 'column' && !noteDrag.ids.includes(column.id)}
						<span class="absolute inset-y-0 z-10 w-0.5 rounded bg-violet-500 pointer-events-none {noteDrag.below ? '-right-[7px]' : '-left-[7px]'}"></span>
					{/if}
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<header
						draggable="true"
						ondragstart={(event) => startColumnDrag(event, column.id, column.name)}
						ondragend={endDrag}
						oncontextmenu={(event) => rowContextMenu(event, menuOf(column), column.name)}
						class="flex items-center gap-2 h-9 pl-3 pr-2 shrink-0 md:cursor-grab"
					>
						<Icon name={STATUS_ICONS[column.kind]} class="w-4 h-4 shrink-0 {COLUMN_TONES[column.color]}" />
						<h3 class="min-w-0 truncate text-xs font-semibold text-slate-700 dark:text-slate-200" title={column.name}>{column.name}</h3>
						<span class="flex-1 text-[11px] text-slate-400 dark:text-slate-500">{all.length}</span>
						<RowActions actions={menuOf(column)} title={column.name} />
					</header>
					<!-- What happens by itself is said where it happens. The row is kept when
					     there is nothing to say, so the columns line up. -->
					<p class="h-4 px-3 -mt-1.5 mb-1.5 shrink-0 truncate text-[11px] leading-4 text-slate-400 dark:text-slate-500" title={rules}>{rules}</p>

					<form class="px-2 pb-2 shrink-0" onsubmit={(event) => { event.preventDefault(); add(column.id); }}>
						<label class="flex items-center gap-1.5 h-8 px-2 rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs text-slate-700 dark:text-slate-200 focus-within:border-violet-500">
							<Icon name="lucide:plus" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
							<input
								type="text"
								bind:value={() => drafts[column.id] ?? '', (value) => (drafts[column.id] = value)}
								placeholder="Add a task…"
								aria-label="Add a task to {column.name}"
								enterkeyhint="done"
								autocomplete="off"
								class="flex-1 min-w-0 bg-transparent border-none outline-none placeholder:text-slate-400"
							/>
						</label>
					</form>

					<div role="list" class="flex-1 min-h-0 overflow-y-auto flex flex-col gap-2 px-2 pt-1 pb-2">
						{#each shownTasks(column) as task (task.id)}
							<TaskCard {task} {column} collectionName={showsCollection ? (collectionNames.get(task.collection_id) ?? null) : null} />
						{:else}
							<p class="py-3 text-center text-xs text-slate-400 dark:text-slate-500">{filtered ? 'Nothing matches' : 'No tasks here'}</p>
						{/each}
						{#if isClosed(column.kind) && all.length > DONE_SHOWN}
							<button
								type="button"
								onclick={() => (notesState.expandedColumns = toggleId(notesState.expandedColumns, column.id))}
								class="py-1.5 text-xs font-medium text-violet-600 dark:text-violet-400 hover:bg-violet-500/10 rounded-md transition-colors"
							>
								{expanded ? 'Show fewer' : `Show all ${all.length}`}
							</button>
						{/if}
					</div>
				</section>
			{/each}
		</div>
	{/if}

	{#if notesState.selecting}
		<NotesSelectionBar />
	{/if}
</div>

<ColumnDialogs bind:editing bind:deleting />

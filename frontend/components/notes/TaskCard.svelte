<!-- One task on the board. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import RowActions from '$frontend/components/common/overlay/RowActions.svelte';
	import NoteCheckMark from './NoteCheckMark.svelte';
	import { openRowMenu, rowContextMenu } from '$frontend/stores/ui/row-menu.svelte';
	import { activateRow, noteTitle, notesState, plainText, selectedNotes } from '$frontend/stores/features/notes.svelte';
	import { menuTitle, nextColumn, noteActions, setColumn, COLUMN_TONES, PRIORITY_TONES, STATUS_ICONS, toggleDone } from '$frontend/services/notes/note-actions';
	import { CHAT_STATES, chatSummary, chatTitle, leadingState, openNoteChat } from '$frontend/services/notes/note-chats';
	import { checklistProgress } from '$shared/utils/note-content';
	import { isClosed, daysUntil, dueLabel, PRIORITY_LABELS } from '$shared/utils/note-tasks';
	import type { NoteColumn, NoteWithImages } from '$shared/types/database/schema';
	import { endDrag, noteDrag, startNoteDrag } from './note-drag.svelte';

	interface Props {
		task: NoteWithImages;
		column: NoteColumn;
		/** Its collection, when the board shows more than one. */
		collectionName: string | null;
	}

	const { task, column, collectionName }: Props = $props();

	const closed = $derived(isClosed(task.status));
	const selected = $derived(notesState.selecting && notesState.selectedIds.includes(task.id));
	const text = $derived(plainText(task).slice(0, 160));
	const progress = $derived(checklistProgress(task.content));
	const days = $derived(task.due_date && !closed ? daysUntil(task.due_date) : null);
	const dueTone = $derived(days === null || days > 1 ? '' : days < 0 ? 'text-red-600 dark:text-red-400 font-medium' : 'text-amber-600 dark:text-amber-400 font-medium');
	const dropLine = $derived(noteDrag.kind === 'note' && noteDrag.overId === task.id && !noteDrag.ids.includes(task.id));
	const hasMeta = $derived(!!task.priority || !!task.due_date || !!progress || task.images.length > 0 || !!collectionName);

	const next = $derived(nextColumn(task));
	const chatState = $derived(leadingState(task.chats));
	/** The AI has stopped writing and nobody has moved the task on: the moment to check it. */
	const toCheck = $derived(chatState === 'answered' && !closed);

	/** Straight to the chat when there is one; otherwise ask which. */
	function openChats(event: MouseEvent): void {
		if (task.chats.length === 1) return void openNoteChat(task.chats[0]);
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		openRowMenu(
			task.chats.map((chat) => ({ id: chat.session_id, label: chatTitle(chat), icon: CHAT_STATES[chat.state].icon, run: () => void openNoteChat(chat) })),
			'Chats', rect.left, rect.bottom + 4
		);
	}

	/** Acting on one of a selection acts on all of it. */
	const targets = () => (selected ? selectedNotes() : [task]);
</script>

<div
	role="listitem"
	data-note-id={task.id}
	draggable="true"
	ondragstart={(event) => startNoteDrag(event, task)}
	ondragend={endDrag}
	oncontextmenu={(event) => rowContextMenu(event, noteActions(targets()), menuTitle(targets()))}
	class="relative rounded-lg border bg-white dark:bg-slate-900 transition-colors
		{selected ? 'border-violet-500 bg-violet-500/5' : 'border-slate-200 dark:border-slate-800 hover:border-violet-400/60'}
		{noteDrag.ids.includes(task.id) ? 'opacity-40' : ''}"
>
	{#if dropLine}
		<span class="absolute inset-x-0 h-0.5 rounded bg-violet-500 pointer-events-none {noteDrag.below ? '-bottom-[5px]' : '-top-[5px]'}"></span>
	{/if}

	<button type="button" onclick={(event) => activateRow(event, task.id)} aria-pressed={notesState.selecting ? selected : undefined} class="w-full text-left pl-9 {next && !toCheck ? 'pr-16' : 'pr-9'} py-2">
		<span class="block text-sm font-medium wrap-anywhere {closed ? 'line-through text-slate-400 dark:text-slate-500' : 'text-slate-800 dark:text-slate-100'}">
			{noteTitle(task)}
		</span>
		{#if text}
			<span class="mt-0.5 text-xs text-slate-500 dark:text-slate-400 line-clamp-2 wrap-anywhere">{text}</span>
		{/if}
		{#if hasMeta}
			<span class="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
				{#if task.priority}
					<span class="flex items-center gap-1"><Icon name="lucide:flag" class="w-3 h-3 {PRIORITY_TONES[task.priority]}" />{PRIORITY_LABELS[task.priority]}</span>
				{/if}
				{#if task.due_date}
					<span class="flex items-center gap-1 {dueTone}" title={days !== null && days < 0 ? 'Overdue' : 'Due'}><Icon name="lucide:calendar" class="w-3 h-3" />{dueLabel(task.due_date)}</span>
				{/if}
				{#if progress}
					<span class="flex items-center gap-1"><Icon name="lucide:list-checks" class="w-3 h-3" />{progress.done}/{progress.total}</span>
				{/if}
				{#if task.images.length > 0}
					<span class="flex items-center gap-1"><Icon name="lucide:image" class="w-3 h-3" />{task.images.length}</span>
				{/if}
				{#if collectionName}
					<span class="flex items-center gap-1 min-w-0"><Icon name="lucide:folder" class="w-3 h-3 shrink-0" /><span class="truncate">{collectionName}</span></span>
				{/if}
			</span>
		{/if}
	</button>

	{#if chatState}
		<div class="flex items-center gap-2 pl-8 pr-2 pb-2 -mt-0.5 {task.pinned ? 'pr-7' : ''}">
			<button
				type="button"
				onclick={openChats}
				disabled={notesState.selecting}
				title="Go to chat"
				class="flex items-center gap-1 min-w-0 h-6 px-1 rounded-md text-[11px] text-slate-500 dark:text-slate-400 hover:text-violet-600 dark:hover:text-violet-400 hover:bg-violet-500/10 transition-colors"
			>
				<Icon name={CHAT_STATES[chatState].icon} class="w-3 h-3 shrink-0 {CHAT_STATES[chatState].tone}" />
				<span class="truncate">{chatSummary(task.chats)}</span>
			</button>
			{#if toCheck && next && !notesState.selecting}
				<button
					type="button"
					onclick={() => void setColumn([task], next)}
					title="Move to {next.name}"
					class="ml-auto flex items-center gap-1 min-w-0 max-w-[50%] h-6 px-2 rounded-md text-[11px] font-medium text-violet-700 dark:text-violet-300 bg-violet-500/10 hover:bg-violet-500/20 transition-colors"
				>
					<Icon name="lucide:arrow-right" class="w-3 h-3 shrink-0" />
					<span class="truncate">{next.name}</span>
				</button>
			{/if}
		</div>
	{/if}

	{#if notesState.selecting}
		<span class="absolute left-2.5 top-2.5 pointer-events-none"><NoteCheckMark checked={selected} /></span>
	{:else}
		<!-- The shortest way to finish a task, and to reopen one. -->
		<button
			type="button"
			onclick={() => void toggleDone(task)}
			title={closed ? 'Reopen' : 'Mark as done'}
			aria-label={closed ? `Reopen ${noteTitle(task)}` : `Mark ${noteTitle(task)} as done`}
			class="absolute left-1 top-1 flex items-center justify-center w-7 h-7 rounded-md hover:bg-emerald-500/10 hover:text-emerald-500 transition-colors {COLUMN_TONES[column.color]}"
		>
			<Icon name={STATUS_ICONS[column.kind]} class="w-4 h-4" />
		</button>
		<span class="absolute right-1.5 top-1.5 flex items-center gap-0.5">
			{#if next && !toCheck}
				<button
					type="button"
					onclick={() => void setColumn([task], next)}
					title="Move to {next.name}"
					aria-label="Move {noteTitle(task)} to {next.name}"
					class="flex items-center justify-center w-6 h-6 rounded-md text-slate-400 hover:text-violet-600 hover:bg-violet-500/10 transition-colors"
				>
					<Icon name="lucide:arrow-right" class="w-3.5 h-3.5" />
				</button>
			{/if}
			<RowActions actions={noteActions([task])} title={noteTitle(task)} /></span>
	{/if}
	{#if task.pinned}
		<Icon name="lucide:pin" class="absolute right-2.5 bottom-2.5 w-3 h-3 text-amber-500" />
	{/if}
</div>

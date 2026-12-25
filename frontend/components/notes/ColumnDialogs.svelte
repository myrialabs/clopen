<!-- Adding, changing and deleting a board column. -->
<script lang="ts">
	import { tick } from 'svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { createColumn, deleteColumn, notesState, tasksOf, updateColumn } from '$frontend/stores/features/notes.svelte';
	import { attempt, COLUMN_DOTS, STATUS_ICONS } from '$frontend/services/notes/note-actions';
	import { closestColumn, COLUMN_COLORS, COLUMN_KINDS, columnChangeProblem } from '$shared/utils/note-tasks';
	import type { NoteColumn, NoteColumnColor, NoteStatus } from '$shared/types/database/schema';

	interface Props {
		/** The column being changed, 'new' for one being added, null when closed. */
		editing: NoteColumn | 'new' | null;
		deleting: NoteColumn | null;
	}

	let { editing = $bindable(), deleting = $bindable() }: Props = $props();

	let name = $state('');
	let kind = $state<NoteStatus>('doing');
	let color = $state<NoteColumnColor>('violet');
	let sentTo = $state('');
	let nextTo = $state('');
	let moveTo = $state('');

	$effect(() => {
		if (!editing) return;
		const column = editing === 'new' ? null : editing;
		name = column?.name ?? '';
		kind = column?.kind ?? 'doing';
		color = column?.color ?? 'violet';
		sentTo = column?.sent_to ?? '';
		nextTo = column?.next_to ?? '';
	});

	const problem = $derived(editing && editing !== 'new' ? columnChangeProblem(notesState.columns, editing.id, kind) : null);

	/** Where a task can go from the column being edited. */
	const targets = $derived(notesState.columns.filter((c) => editing === 'new' || c.id !== editing?.id));

	const others = $derived(notesState.columns.filter((c) => c.id !== deleting?.id));
	const inside = $derived(deleting ? tasksOf(deleting.id).length : 0);

	$effect(() => {
		if (deleting) moveTo = closestColumn(others, deleting.kind)?.id ?? '';
	});

	/** A new column goes last, which may be off screen. */
	async function addColumn(values: Parameters<typeof createColumn>[0]): Promise<void> {
		const id = await createColumn(values);
		await tick();
		document.querySelector(`[data-column-id="${id}"]`)?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
	}

	function save(): void {
		const column = editing;
		const values = { name: name.trim(), kind, color, sentTo: sentTo || null, nextTo: nextTo || null };
		if (!column || !values.name || problem) return;
		editing = null;
		void attempt(
			() => (column === 'new' ? addColumn(values) : updateColumn(column.id, values)),
			column === 'new' ? 'Could not add the column' : 'Could not change the column'
		);
	}

	function remove(): void {
		const column = deleting;
		if (!column) return;
		const target = inside > 0 ? moveTo : null;
		deleting = null;
		void attempt(() => deleteColumn(column.id, target), 'Could not delete the column');
	}

	const INPUT =
		'w-full h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100 outline-none focus:border-violet-500';
	const HEADING = 'text-lg font-semibold text-slate-900 dark:text-slate-100';
	const LABEL = 'text-xs font-medium text-slate-600 dark:text-slate-300';
</script>

<Dialog
	isOpen={editing !== null}
	onClose={() => (editing = null)}
	title={editing === 'new' ? 'Add column' : 'Edit column'}
	confirmText={editing === 'new' ? 'Add' : 'Save'}
	confirmDisabled={!name.trim() || problem !== null}
	onConfirm={save}
>
	<div class="flex flex-col gap-4 text-left">
		<!-- A dialog with its own content draws its own heading. -->
		<h3 class={HEADING}>{editing === 'new' ? 'Add column' : 'Edit column'}</h3>
		<label class="flex flex-col gap-1.5">
			<span class={LABEL}>Name</span>
			<input
				type="text"
				bind:value={name}
				placeholder="Review"
				maxlength="120"
				autocomplete="off"
				class={INPUT}
				onkeydown={(event) => {
					if (event.key !== 'Enter' || event.isComposing) return;
					event.preventDefault();
					event.stopPropagation();
					save();
				}}
			/>
		</label>

		<fieldset>
			<legend class="{LABEL} mb-1.5">Stage of the work</legend>
			<div class="grid grid-cols-2 gap-1.5">
			{#each COLUMN_KINDS as option (option.id)}
				<label class="flex items-start gap-2 px-2.5 py-2 rounded-lg border cursor-pointer transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-violet-500/40 {kind === option.id
					? 'border-violet-500 bg-violet-500/5'
					: 'border-slate-200 dark:border-slate-700 hover:border-violet-400/60'}">
					<input type="radio" name="column-kind" value={option.id} bind:group={kind} class="sr-only" />
					<Icon name={STATUS_ICONS[option.id]} class="w-4 h-4 mt-0.5 shrink-0 {kind === option.id ? 'text-violet-600 dark:text-violet-400' : 'text-slate-400'}" />
					<span class="min-w-0">
						<span class="block text-sm font-medium text-slate-800 dark:text-slate-100">{option.label}</span>
						<span class="block text-xs text-slate-500 dark:text-slate-400">{option.hint}</span>
					</span>
				</label>
			{/each}
			</div>
			{#if problem}<p class="mt-1.5 text-xs text-red-600 dark:text-red-400" role="alert">{problem}.</p>{/if}
		</fieldset>

		<div class="flex flex-col gap-3">
			<label class="flex flex-col gap-1.5">
				<span class={LABEL}>When a task is sent to a chat, move it to</span>
				<select bind:value={sentTo} class="{INPUT} cursor-pointer">
					<option value="">Don't move it</option>
					{#each targets as column (column.id)}<option value={column.id}>{column.name}</option>{/each}
				</select>
			</label>
			<label class="flex flex-col gap-1.5">
				<span class={LABEL}>Next column</span>
				<select bind:value={nextTo} class="{INPUT} cursor-pointer">
					<option value="">None</option>
					{#each targets as column (column.id)}<option value={column.id}>{column.name}</option>{/each}
				</select>
				<span class="text-xs text-slate-500 dark:text-slate-400">Adds a button to each task that moves it on once you have checked it.</span>
			</label>
		</div>

		<fieldset>
			<legend class="{LABEL} mb-2">Color</legend>
			<div class="flex flex-wrap gap-2">
				{#each COLUMN_COLORS as option (option)}
					<label title={option} class="relative flex items-center justify-center w-7 h-7 rounded-full cursor-pointer has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-violet-500/60 {COLUMN_DOTS[option]}">
						<input type="radio" name="column-color" value={option} bind:group={color} aria-label={option} class="sr-only" />
						{#if color === option}<Icon name="lucide:check" class="w-4 h-4 text-white" />{/if}
					</label>
				{/each}
			</div>
		</fieldset>
	</div>
</Dialog>

<Dialog
	isOpen={deleting !== null}
	onClose={() => (deleting = null)}
	title="Delete column"
	type="warning"
	confirmText="Delete"
	onConfirm={remove}
>
	<div class="flex flex-col gap-3 text-left text-sm text-slate-600 dark:text-slate-300">
		<h3 class={HEADING}>Delete column</h3>
		{#if inside > 0}
			<p>"{deleting?.name}" has {inside} {inside === 1 ? 'task' : 'tasks'}. Nothing in it is deleted; choose where to move {inside === 1 ? 'it' : 'them'}.</p>
			<label class="flex flex-col gap-1.5">
				<span class={LABEL}>Move to</span>
				<select bind:value={moveTo} class="{INPUT} cursor-pointer">
					{#each others as column (column.id)}<option value={column.id}>{column.name}</option>{/each}
				</select>
			</label>
		{:else}
			<p>"{deleting?.name}" is empty and will be deleted.</p>
		{/if}
	</div>
</Dialog>

<script lang="ts">
	/**
	 * The confirmation before deleting notes or tasks — one, or a selection.
	 *
	 * Mounted once; whatever asks calls `requestDeleteNotes`, so every way to
	 * delete says the same thing, including that the images go too.
	 */
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import { notesState, deleteNotes, noteTitle } from '$frontend/stores/features/notes.svelte';
	import { attempt } from '$frontend/services/notes/note-actions';

	const notes = $derived(notesState.notes.filter((n) => notesState.pendingDeleteIds.includes(n.id)));
	const images = $derived(notes.reduce((sum, n) => sum + n.images.length, 0));
	const noun = $derived(notes[0]?.status ? 'task' : 'note');
	const message = $derived.by(() => {
		const what = notes.length === 1 ? `"${noteTitle(notes[0])}"` : `${notes.length} ${noun}s`;
		const withImages = images > 0 ? ` and ${images} attached ${images === 1 ? 'image' : 'images'}` : '';
		return `${what}${withImages} will be deleted. This cannot be undone.`;
	});

	function close(): void {
		notesState.pendingDeleteIds = [];
	}

	function confirm(): void {
		const ids = notes.map((n) => n.id);
		close();
		void attempt(() => deleteNotes(ids), 'Failed to delete');
	}
</script>

<Dialog
	isOpen={notes.length > 0}
	onClose={close}
	title={notes.length > 1 ? `Delete ${notes.length} ${noun}s` : `Delete ${noun}`}
	type="warning"
	{message}
	confirmText="Delete"
	onConfirm={confirm}
/>

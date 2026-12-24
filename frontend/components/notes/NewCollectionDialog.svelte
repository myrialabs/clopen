<!-- Naming a new collection, from wherever one can be chosen. -->
<script lang="ts">
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import { createCollection, moveNotes, notesState } from '$frontend/stores/features/notes.svelte';
	import { attempt } from '$frontend/services/notes/note-actions';

	let name = $state('');
	const request = $derived(notesState.newCollection);

	function close(): void {
		notesState.newCollection = null;
		name = '';
	}

	function create(value?: string): void {
		const wanted = (value ?? '').trim();
		const asked = request;
		close();
		if (!wanted || !asked) return;
		void attempt(async () => {
			const collection = await createCollection(wanted);
			if (!collection) return;
			if (asked.noteIds.length > 0) await moveNotes({ ids: asked.noteIds, collectionId: collection.id });
			if (asked.showOnBoard) notesState.boardCollectionId = collection.id;
		}, 'Failed to create collection');
	}
</script>

<Dialog
	isOpen={request !== null}
	onClose={close}
	title="New collection"
	message={notesState.scope === 'global'
		? 'Groups notes and tasks. A global collection is shown in every project.'
		: 'Groups notes and tasks inside this project.'}
	bind:inputValue={name}
	inputPlaceholder="Collection name"
	confirmText="Create"
	onConfirm={create}
/>

<script lang="ts">
	/**
	 * The review surface for everything this chat changed.
	 *
	 * Hosted at workspace level rather than inside the chat panel: it is opened
	 * from the summary row of the composer AND from the violet marker in Files
	 * and Git, and those panels can be on screen with the chat hidden.
	 *
	 * A bare shell, like Notes: the title and the totals live in the sidebar, so
	 * the diff gets the dialog's full height instead of paying a row for a header
	 * that is mostly empty space.
	 */
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import ChangesView from './ChangesView.svelte';
	import { sessionState } from '$frontend/stores/core/sessions.svelte';
	import { aiChangesModal, closeAiChanges } from '$frontend/stores/ui/ai-changes-modal.svelte';

	const sessionId = $derived(sessionState.currentSession?.id);

	let view = $state<ChangesView | null>(null);

	// Escape, the backdrop and the close button all go through the view, which
	// asks before dropping unsaved edits.
	function handleClose() {
		if (view) view.requestClose();
		else closeAiChanges();
	}
</script>

<Modal
	isOpen={aiChangesModal.isOpen}
	onClose={handleClose}
	bare
	mobileFullscreen
	ariaLabelledBy="ai-changes-title"
	frame="wide"
	className="bg-slate-50! dark:bg-slate-950!"
>
	{#snippet children()}
		<ChangesView
			bind:this={view}
			{sessionId}
			focusPath={aiChangesModal.focusPath}
			onClose={closeAiChanges}
			onNavigateAway={closeAiChanges}
		/>
	{/snippet}
</Modal>

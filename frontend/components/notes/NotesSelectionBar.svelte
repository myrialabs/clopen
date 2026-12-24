<!-- What to do with the picked notes or tasks; sits under the list while picking. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import BulkButton from '$frontend/components/settings/common/BulkButton.svelte';
	import { openRowMenu } from '$frontend/stores/ui/row-menu.svelte';
	import { allSelected, exitSelection, requestDeleteNotes, selectedNotes, toggleSelectAll } from '$frontend/stores/features/notes.svelte';
	import { menuTitle, noteActions, sendToChat } from '$frontend/services/notes/note-actions';

	const picked = $derived(selectedNotes());
	const none = $derived(picked.length === 0);

	const BUTTON =
		'flex items-center justify-center w-8 h-8 shrink-0 rounded-md text-slate-500 dark:text-slate-400 transition-colors disabled:opacity-40 disabled:pointer-events-none';

	function openMenu(event: MouseEvent): void {
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		openRowMenu(noteActions(picked), menuTitle(picked), rect.left, rect.top - 4);
	}
</script>

<div class="flex items-center gap-1 px-2 py-1.5 shrink-0 border-t border-slate-200 dark:border-slate-800 bg-violet-500/5">
	<span class="px-1 text-xs font-medium whitespace-nowrap text-slate-700 dark:text-slate-200" aria-live="polite">{picked.length} selected</span>
	<BulkButton label={allSelected() ? 'Clear' : 'Select all'} of="Notes" onclick={toggleSelectAll} />
	<span class="flex-1"></span>
	<button type="button" class="{BUTTON} hover:text-violet-600 hover:bg-violet-500/10" disabled={none} onclick={() => void sendToChat(picked)} title="Send to chat" aria-label="Send to chat">
		<Icon name="lucide:message-square-plus" class="w-4 h-4" />
	</button>
	<button type="button" class="{BUTTON} hover:text-red-600 hover:bg-red-500/10" disabled={none} onclick={() => requestDeleteNotes(picked.map((n) => n.id))} title="Delete" aria-label="Delete selected">
		<Icon name="lucide:trash-2" class="w-4 h-4" />
	</button>
	<button type="button" class="{BUTTON} hover:text-violet-600 hover:bg-violet-500/10" disabled={none} onclick={openMenu} title="More actions" aria-label="More actions" aria-haspopup="menu">
		<Icon name="lucide:ellipsis" class="w-4 h-4" />
	</button>
	<button type="button" class="{BUTTON} hover:bg-slate-500/10" onclick={exitSelection} title="Stop selecting" aria-label="Stop selecting">
		<Icon name="lucide:x" class="w-4 h-4" />
	</button>
</div>

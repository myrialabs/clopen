<!-- The one menu every Git panel row opens; see `git-row-menu.svelte.ts`. -->
<script lang="ts">
	import ContextMenu, { type ContextMenuEntry } from '$frontend/components/common/overlay/ContextMenu.svelte';
	import { gitRowMenu, closeGitRowMenu, findRowAction, type RowAction, type RowActionEntry } from '$frontend/stores/ui/git-row-menu.svelte';

	function toEntries(entries: RowActionEntry[]): ContextMenuEntry[] {
		return entries.map((entry): ContextMenuEntry => {
			if ('separator' in entry) return { type: 'separator' };
			if ('heading' in entry) return { type: 'label', label: entry.heading };
			return {
				id: entry.id,
				label: entry.label,
				icon: entry.icon,
				danger: entry.danger,
				disabled: entry.disabled || entry.busy,
				hint: entry.hint,
				children: entry.children ? toEntries(entry.children) : undefined
			};
		});
	}

	const isPrimary = (entry: RowActionEntry) => 'id' in entry && !!(entry as RowAction).primary;

	// The row lists its primary action last, next to ⋯, where the thumb is; a
	// menu reads top-down, so there it comes first.
	const items = $derived<ContextMenuEntry[]>(
		toEntries([
			...gitRowMenu.actions.filter(isPrimary),
			...gitRowMenu.actions.filter((entry) => !isPrimary(entry))
		])
	);

	function select(id: string) {
		findRowAction(gitRowMenu.actions, id)?.run();
	}
</script>

{#if gitRowMenu.isOpen}
	<ContextMenu
		{items}
		x={gitRowMenu.x}
		y={gitRowMenu.y}
		title={gitRowMenu.title}
		presentation="auto"
		onSelect={select}
		onClose={closeGitRowMenu}
	/>
{/if}

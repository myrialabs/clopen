<!-- The one menu every row opens (projects, Git, Files, DB Client); see `row-menu.svelte.ts`. -->
<script lang="ts">
	import ContextMenu, { type ContextMenuEntry } from '$frontend/components/common/overlay/ContextMenu.svelte';
	import { rowMenu, closeRowMenu, findRowAction, type RowAction, type RowActionEntry } from '$frontend/stores/ui/row-menu.svelte';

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
			...rowMenu.actions.filter(isPrimary),
			...rowMenu.actions.filter((entry) => !isPrimary(entry))
		])
	);

	function select(id: string) {
		findRowAction(rowMenu.actions, id)?.run();
	}
</script>

{#if rowMenu.isOpen}
	<ContextMenu
		{items}
		x={rowMenu.x}
		y={rowMenu.y}
		title={rowMenu.title}
		presentation="auto"
		onSelect={select}
		onClose={closeRowMenu}
	/>
{/if}

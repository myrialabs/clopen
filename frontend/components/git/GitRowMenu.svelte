<!-- The one menu every Git panel row opens; see `git-row-menu.svelte.ts`. -->
<script lang="ts">
	import ContextMenu, { type ContextMenuItem } from '$frontend/components/common/overlay/ContextMenu.svelte';
	import { gitRowMenu, closeGitRowMenu } from '$frontend/stores/ui/git-row-menu.svelte';

	// The row lists its primary action last, next to ⋯, where the thumb is; a
	// menu reads top-down, so there it comes first.
	const items = $derived<ContextMenuItem[]>(
		[
			...gitRowMenu.actions.filter((action) => action.primary),
			...gitRowMenu.actions.filter((action) => !action.primary)
		].map((action) => ({
			id: action.id,
			label: action.label,
			icon: action.icon,
			danger: action.danger,
			disabled: action.disabled || action.busy
		}))
	);

	function select(id: string) {
		gitRowMenu.actions.find((action) => action.id === id)?.run();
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

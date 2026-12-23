<!--
  Header of one section in the PROJECTS list — a user group or one of the
  built-ins ("No group", "Archived"). They all look and act the same: clicking
  folds the section, the ⋯ menu reorders it, and the header takes a dragged
  project when the navigator passes `onDrop`. Only user groups can also be
  renamed or deleted (deleting just ungroups their projects).
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import ContextMenu, { type ContextMenuEntry } from '$frontend/components/common/overlay/ContextMenu.svelte';
	import { isBuiltinGroup, type ProjectGroup } from '$frontend/utils/project-groups';
	import {
		projectGroupsState,
		toggleProjectGroupCollapsed,
		openRenameProjectGroup,
		moveProjectGroup,
		moveProjectGroupToEdge,
		deleteProjectGroup
	} from '$frontend/stores/ui/project-groups.svelte';

	interface Props {
		group: ProjectGroup;
		count: number;
		/** Shown open regardless of the stored state, e.g. while searching. */
		forceOpen?: boolean;
		/** Drag-and-drop target; omitted when the list cannot take drops. */
		onDrop?: (sectionId: string) => void;
		dropEnabled?: boolean;
	}

	const { group, count, forceOpen = false, onDrop, dropEnabled = false }: Props = $props();

	let menu = $state<{ x: number; y: number } | null>(null);
	let dragOver = $state(false);

	const builtin = $derived(isBuiltinGroup(group.id));
	const open = $derived(forceOpen || !group.collapsed);
	const index = $derived(projectGroupsState.groups.findIndex((g) => g.id === group.id));
	const menuItems = $derived<ContextMenuEntry[]>([
		...(builtin ? [] : [{ id: 'rename', label: 'Rename group', icon: 'lucide:pencil' } as ContextMenuEntry]),
		{ id: 'up', label: 'Move up', icon: 'lucide:arrow-up', disabled: index <= 0 },
		{ id: 'down', label: 'Move down', icon: 'lucide:arrow-down', disabled: index >= projectGroupsState.groups.length - 1 },
		...(index > 0 ? [{ id: 'top', label: 'Move to top', icon: 'lucide:arrow-up-to-line' } as ContextMenuEntry] : []),
		...(index >= 0 && index < projectGroupsState.groups.length - 1
			? [{ id: 'bottom', label: 'Move to bottom', icon: 'lucide:arrow-down-to-line' } as ContextMenuEntry]
			: []),
		...(builtin
			? []
			: [
					{ type: 'separator' } as ContextMenuEntry,
					{ id: 'delete', label: 'Delete group', icon: 'lucide:trash-2', danger: true } as ContextMenuEntry
				])
	]);

	function openMenu(event: MouseEvent) {
		event.preventDefault();
		event.stopPropagation();
		menu = { x: event.clientX, y: event.clientY };
	}

	function handleMenu(action: string) {
		if (action === 'rename') openRenameProjectGroup(group.id);
		else if (action === 'up') moveProjectGroup(group.id, -1);
		else if (action === 'down') moveProjectGroup(group.id, 1);
		else if (action === 'top') moveProjectGroupToEdge(group.id, 'top');
		else if (action === 'bottom') moveProjectGroupToEdge(group.id, 'bottom');
		else if (action === 'delete') deleteProjectGroup(group.id);
	}

	function handleDragOver(event: DragEvent) {
		if (!dropEnabled || !onDrop) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
		dragOver = true;
	}

	function handleDrop(event: DragEvent) {
		dragOver = false;
		if (!dropEnabled || !onDrop) return;
		event.preventDefault();
		onDrop(group.id);
	}
</script>

<div
	class="flex items-center gap-1 mt-1 rounded-md transition-colors {dragOver
		? 'bg-violet-500/10 ring-1 ring-inset ring-violet-400/60'
		: ''}"
	role="group"
	ondragover={handleDragOver}
	ondragleave={() => (dragOver = false)}
	ondrop={handleDrop}
	oncontextmenu={openMenu}
>
	<button
		type="button"
		class="flex-1 min-w-0 flex items-center gap-1.5 py-1.5 px-1 bg-transparent border-none text-left text-xs font-semibold text-slate-600 dark:text-slate-400 cursor-pointer hover:text-slate-900 dark:hover:text-slate-200"
		onclick={() => toggleProjectGroupCollapsed(group.id)}
		aria-expanded={open}
		title={open ? 'Collapse group' : 'Expand group'}
	>
		<Icon
			name="lucide:chevron-right"
			class="w-3.5 h-3.5 shrink-0 transition-transform duration-200 {open ? 'rotate-90' : ''}"
		/>
		<span class="truncate">{group.name}</span>
		<span class="shrink-0 text-3xs font-medium text-slate-400 dark:text-slate-500 tabular-nums">{count}</span>
	</button>
	<button
		type="button"
		class="flex items-center justify-center w-6 h-6 shrink-0 bg-transparent border-none rounded-md text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200"
		onclick={openMenu}
		aria-label="Group actions"
		title="Group actions"
	>
		<Icon name="lucide:ellipsis" class="w-3.5 h-3.5" />
	</button>
</div>

{#if menu}
	<ContextMenu
		items={menuItems}
		x={menu.x}
		y={menu.y}
		presentation="auto"
		title={group.name}
		onSelect={handleMenu}
		onClose={() => (menu = null)}
	/>
{/if}

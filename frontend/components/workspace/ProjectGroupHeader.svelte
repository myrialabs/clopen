<!--
  Header of one section in the PROJECTS list — a user group or one of the
  built-ins ("No group", "Archived"). They all look and act the same: clicking
  folds the section, ⋯ or a right-click opens its menu, and where the navigator
  passes the drag handlers the header can be dragged to reorder the groups and
  takes a dropped project or group.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import type { ProjectGroup } from '$frontend/utils/project-groups';
	import { toggleProjectGroupCollapsed } from '$frontend/stores/ui/project-groups.svelte';
	import { getProjectsStatus } from '$frontend/stores/core/presence.svelte';
	import { openGroupMenu } from '$frontend/services/project/group-menu';

	interface Props {
		group: ProjectGroup;
		/** Every project in the section, shown or folded away. */
		projectIds: string[];
		/** The ones folded away; their activity shows on the header instead. */
		hiddenIds?: string[];
		/** Shown open regardless of the stored state, e.g. while searching. */
		forceOpen?: boolean;
		/** Drag-and-drop target; omitted when the list cannot take drops. */
		onDrop?: (sectionId: string) => void;
		dropEnabled?: boolean;
		/** Makes the header itself draggable, to reorder the groups. */
		onDragStart?: (event: DragEvent, sectionId: string) => void;
		onDragEnd?: () => void;
		dragEnabled?: boolean;
		dragged?: boolean;
		/** The folder dialog is about to open from this group's menu. */
		onAddProject?: () => void;
	}

	const {
		group,
		projectIds,
		hiddenIds = [],
		forceOpen = false,
		onDrop,
		dropEnabled = false,
		onDragStart,
		onDragEnd,
		dragEnabled = false,
		dragged = false,
		onAddProject
	}: Props = $props();

	let dragOver = $state(false);

	const open = $derived(forceOpen || !group.collapsed);
	const hiddenStatus = $derived(getProjectsStatus(hiddenIds));

	function openMenu(event: MouseEvent) {
		openGroupMenu(group, event, { projectIds, onAddProject });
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
		: ''} {dragged ? 'opacity-50' : ''}"
	role="group"
	draggable={dragEnabled}
	ondragstart={(event) => onDragStart?.(event, group.id)}
	ondragend={() => onDragEnd?.()}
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
		<span class="shrink-0 text-3xs font-medium text-slate-400 dark:text-slate-500 tabular-nums">{projectIds.length}</span>
		{#if hiddenStatus}
			<span
				class="w-2 h-2 shrink-0 rounded-full {hiddenStatus.color}"
				role="img"
				aria-label={hiddenStatus.label}
				title={hiddenStatus.label}
			></span>
		{/if}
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

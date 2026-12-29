<!--
  The overlays behind project groups, mounted once (ModalProvider) so the
  desktop sidebar and the mobile project sheet open the same ones:

  - the name dialog, for a new group or a rename;
  - the confirmation before deleting a group that has projects in it;
  - the "Move to group" picker, a menu at the point the user clicked, listing
    every section in sidebar order — user groups and the built-ins "No group"
    and "Archived" alike — plus "New group…".
-->
<script lang="ts">
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import ContextMenu, { type ContextMenuEntry } from '$frontend/components/common/overlay/ContextMenu.svelte';
	import {
		projectGroupsState,
		closeProjectGroupDialog,
		submitProjectGroupDialog,
		closeProjectGroupPicker,
		closeDeleteProjectGroup,
		deleteProjectGroup,
		openCreateProjectGroup
	} from '$frontend/stores/ui/project-groups.svelte';
	import {
		moveProjectsToSection,
		projectSectionId,
		restoreProjects
	} from '$frontend/stores/ui/project-selection.svelte';
	import { ARCHIVED_ID, UNGROUPED_ID } from '$frontend/utils/project-groups';
	import type { IconName } from '$shared/types/ui/icons';

	function sectionIcon(id: string): IconName {
		if (id === ARCHIVED_ID) return 'lucide:archive';
		if (id === UNGROUPED_ID) return 'lucide:folder-minus';
		return 'lucide:folder-closed';
	}

	let nameValue = $state('');

	// Re-seed the input every time the dialog opens, never while typing.
	$effect(() => {
		const mode = projectGroupsState.dialog.mode;
		if (mode) nameValue = projectGroupsState.dialog.name;
	});

	const dialogOpen = $derived(projectGroupsState.dialog.mode !== null);
	const isRename = $derived(projectGroupsState.dialog.mode === 'rename');

	const deleting = $derived(projectGroupsState.groups.find((g) => g.id === projectGroupsState.deletingId));
	const deletingCount = $derived(deleting?.projectIds.length ?? 0);

	const picker = $derived(projectGroupsState.picker);

	const pickerEntries = $derived.by<ContextMenuEntry[]>(() => {
		if (!picker) return [];
		const ids = picker.projectIds;
		return [
			{ type: 'label', label: ids.length > 1 ? `Move ${ids.length} projects to` : 'Move to group' },
			...projectGroupsState.groups.map(
				(g): ContextMenuEntry => ({
					id: `group:${g.id}`,
					label: g.name,
					icon: sectionIcon(g.id),
					checked: ids.every((id) => projectSectionId(id) === g.id)
				})
			),
			{ type: 'separator' },
			{ id: 'new', label: 'New group…', icon: 'lucide:folder-plus' }
		];
	});

	function handlePick(action: string) {
		const current = picker;
		if (!current) return;
		if (action === 'new') {
			// A new group is a live section, so archived picks come back out.
			openCreateProjectGroup(current.projectIds, () => {
				restoreProjects(current.projectIds);
				current.onDone?.();
			});
			return;
		}
		moveProjectsToSection(current.projectIds, action.slice('group:'.length));
		current.onDone?.();
	}
</script>

<Dialog
	isOpen={dialogOpen}
	onClose={closeProjectGroupDialog}
	title={isRename ? 'Rename Group' : 'New Group'}
	message={isRename
		? 'Give this group a new name.'
		: 'Group projects by workplace, client, or anything that helps you find them.'}
	bind:inputValue={nameValue}
	inputPlaceholder="e.g. Office, Client A, Personal"
	confirmText={isRename ? 'Rename' : 'Create'}
	confirmDisabled={!nameValue.trim()}
	onConfirm={(value) => submitProjectGroupDialog(value ?? '')}
/>

<Dialog
	isOpen={Boolean(deleting)}
	onClose={closeDeleteProjectGroup}
	type="warning"
	title="Delete Group"
	message={`Delete "${deleting?.name ?? ''}"? Only the group is removed: its ${deletingCount === 1 ? 'project stays' : `${deletingCount} projects stay`} in Clopen, outside any group.`}
	confirmText="Delete group"
	onConfirm={() => {
		if (deleting) deleteProjectGroup(deleting.id);
	}}
/>

{#if picker}
	<ContextMenu
		items={pickerEntries}
		x={picker.x}
		y={picker.y}
		presentation="auto"
		title="Move to group"
		onSelect={handlePick}
		onClose={closeProjectGroupPicker}
	/>
{/if}

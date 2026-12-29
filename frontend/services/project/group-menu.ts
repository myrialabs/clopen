/**
 * The menu of one group in the sidebar — its ⋯ button, a right-click, a
 * long-press, or its label in the icon-only sidebar. Every one opens this, so
 * they always offer the same actions; the navigator passes in only what it owns.
 */

import { projectState } from '$frontend/stores/core/projects.svelte';
import {
	collapseOtherProjectGroups,
	moveProjectGroup,
	openRenameProjectGroup,
	requestDeleteProjectGroup,
	setProjectGroupsCollapsed
} from '$frontend/stores/ui/project-groups.svelte';
import { selectProjects, visibleGroupIds } from '$frontend/stores/ui/project-selection.svelte';
import { openNewProjectDialogForGroup } from '$frontend/stores/ui/quick-panels.svelte';
import { menuPoint, openRowMenu, type RowAction, type RowActionEntry } from '$frontend/stores/ui/row-menu.svelte';
import { isBuiltinGroup, type GroupMove, type ProjectGroup } from '$frontend/utils/project-groups';

export interface GroupMenuHost {
	/** The projects listed under the group right now. */
	projectIds: string[];
	/** The folder dialog is about to open; a navigator covering the workspace closes. */
	onAddProject?: () => void;
	/** False where there are no checkboxes to select with, i.e. the icon-only sidebar. */
	selectable?: boolean;
}

export function openGroupMenu(group: ProjectGroup, event: MouseEvent, host: GroupMenuHost): void {
	event.preventDefault();
	event.stopPropagation();

	const builtin = isBuiltinGroup(group.id);
	const visible = visibleGroupIds(projectState.projects);
	const index = visible.indexOf(group.id);
	const isFirst = index <= 0;
	const isLast = index === -1 || index === visible.length - 1;
	const move = (id: GroupMove, label: string, icon: RowAction['icon'], disabled: boolean): RowAction => ({
		id, label, icon, disabled, run: () => moveProjectGroup(group.id, id, visible)
	});

	const entries: RowActionEntry[] = [];
	if (!builtin) {
		entries.push(
			{ id: 'add-project', label: 'Add project', icon: 'lucide:folder-plus',
				run: () => { host.onAddProject?.(); openNewProjectDialogForGroup(group.id); } },
			{ id: 'rename', label: 'Rename group', icon: 'lucide:pencil', run: () => openRenameProjectGroup(group.id) }
		);
	}
	if (host.selectable !== false) {
		entries.push({ id: 'select', label: 'Select projects', icon: 'lucide:list-checks', disabled: host.projectIds.length === 0,
			run: () => {
				// Only rows on screen can be selected, so the group has to be open.
				setProjectGroupsCollapsed([group.id], false);
				selectProjects(host.projectIds);
			} });
	}
	entries.push(
		{ id: 'collapse-others', label: 'Collapse others', icon: 'lucide:fold-vertical', disabled: visible.length < 2,
			run: () => collapseOtherProjectGroups(group.id, visible) },
		{ separator: true },
		move('up', 'Move up', 'lucide:arrow-up', isFirst),
		move('down', 'Move down', 'lucide:arrow-down', isLast),
		move('top', 'Move to top', 'lucide:arrow-up-to-line', isFirst),
		move('bottom', 'Move to bottom', 'lucide:arrow-down-to-line', isLast)
	);
	if (!builtin) {
		entries.push(
			{ separator: true },
			{ id: 'delete', label: 'Delete group', icon: 'lucide:trash-2', danger: true, run: () => requestDeleteProjectGroup(group.id) }
		);
	}

	const { x, y } = menuPoint(event);
	openRowMenu(entries, group.name, x, y);
}

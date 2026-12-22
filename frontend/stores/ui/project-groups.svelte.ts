/**
 * Project Groups Store
 * SSOT for the sidebar's named project groups ("Office A", "Client B") and
 * the order/fold of the two built-ins, "No group" and "Archived". Archived
 * membership itself stays in the project-selection store (archivedIds).
 *
 * Like pins and archive, groups are list organisation only — no backend call
 * beyond persisting the whole list via `user:save-state`, sessions and data
 * untouched. The list math lives in `utils/project-groups.ts`; this store
 * holds the result and drives the shared group overlays, mounted once in
 * ModalProvider so desktop and mobile navigators open the same ones.
 */

import ws from '$frontend/utils/ws';
import {
	assignToGroup,
	findGroupOf,
	insertGroup,
	isBuiltinGroup,
	moveGroup,
	newGroupId,
	normalizeGroups,
	type ProjectGroup
} from '$frontend/utils/project-groups';
import { debug } from '$shared/utils/logger';

interface GroupDialogState {
	/** `create` asks for a name for a new group; `rename` edits an existing one. */
	mode: 'create' | 'rename' | null;
	groupId: string | null;
	/** Projects that go into the new group once it is created. */
	projectIds: string[];
	name: string;
	onDone: (() => void) | null;
}

interface GroupPickerState {
	projectIds: string[];
	x: number;
	y: number;
	onDone: (() => void) | null;
}

export const projectGroupsState = $state<{
	groups: ProjectGroup[];
	dialog: GroupDialogState;
	picker: GroupPickerState | null;
	addProjectGroupId: string | null;
}>({
	// Built-ins exist from the start, before the saved list is restored.
	groups: normalizeGroups(null),
	dialog: { mode: null, groupId: null, projectIds: [], name: '', onDone: null },
	picker: null,
	addProjectGroupId: null
});

function persist(): void {
	ws.http('user:save-state', { key: 'projectGroups', value: $state.snapshot(projectGroupsState.groups) }).catch(
		(err) => {
			debug.error('project', 'Error saving projectGroups to server:', err);
		}
	);
}

function commit(groups: ProjectGroup[]): void {
	if (groups === projectGroupsState.groups) return;
	projectGroupsState.groups = groups;
	persist();
}

export function restoreProjectGroups(raw: unknown): void {
	projectGroupsState.groups = normalizeGroups(raw);
}

export function getProjectGroup(projectId: string | undefined): ProjectGroup | undefined {
	return findGroupOf(projectGroupsState.groups, projectId);
}

export function createProjectGroup(name: string, projectIds: string[] = []): string | null {
	const trimmed = name.trim();
	if (!trimmed) return null;
	const id = newGroupId();
	const groups = insertGroup(projectGroupsState.groups, { id, name: trimmed, collapsed: false, projectIds: [] });
	commit(assignToGroup(groups, projectIds, id));
	return id;
}

export function renameProjectGroup(groupId: string, name: string): void {
	const trimmed = name.trim();
	if (!trimmed || isBuiltinGroup(groupId)) return;
	commit(projectGroupsState.groups.map((g) => (g.id === groupId ? { ...g, name: trimmed } : g)));
}

/** Removes the group only — its projects fall back to "No group". Built-ins stay. */
export function deleteProjectGroup(groupId: string): void {
	if (isBuiltinGroup(groupId)) return;
	commit(projectGroupsState.groups.filter((g) => g.id !== groupId));
}

// ========================================
// Motion
// ========================================

/**
 * Rows slide only right after the user folds a group or moves a project
 * between groups. Everything else that adds or removes rows — the first
 * load, typing a search — stays instant, so the list never ripples on its own.
 */
let motionUntil = 0;

export function markGroupMotion(): void {
	motionUntil = Date.now() + 400;
}

/** Slide duration for a group row right now: animated or instant. */
export function groupRowDuration(): number {
	return Date.now() < motionUntil ? 180 : 0;
}

export function toggleProjectGroupCollapsed(groupId: string): void {
	markGroupMotion();
	commit(projectGroupsState.groups.map((g) => (g.id === groupId ? { ...g, collapsed: !g.collapsed } : g)));
}

export function moveProjectGroup(groupId: string, delta: -1 | 1): void {
	commit(moveGroup(projectGroupsState.groups, groupId, delta));
}

/** `null` takes the projects out of every group. */
export function moveProjectsToGroup(projectIds: (string | undefined)[], groupId: string | null): void {
	markGroupMotion();
	commit(assignToGroup(projectGroupsState.groups, projectIds, groupId));
}

export function openAddProjectToGroup(groupId: string): boolean {
	if (isBuiltinGroup(groupId) || !projectGroupsState.groups.some((group) => group.id === groupId)) return false;
	projectGroupsState.addProjectGroupId = groupId;
	return true;
}

export function closeAddProjectToGroup(): void {
	projectGroupsState.addProjectGroupId = null;
}

/** Drop a deleted project from its group. */
export function pruneProjectFromGroups(projectId: string | undefined): void {
	if (!getProjectGroup(projectId)) return;
	commit(assignToGroup(projectGroupsState.groups, [projectId], null));
}

// ========================================
// Name dialog
// ========================================

export function openCreateProjectGroup(projectIds: string[] = [], onDone?: () => void): void {
	projectGroupsState.dialog = { mode: 'create', groupId: null, projectIds, name: '', onDone: onDone ?? null };
}

export function openRenameProjectGroup(groupId: string): void {
	if (isBuiltinGroup(groupId)) return;
	const group = projectGroupsState.groups.find((g) => g.id === groupId);
	if (!group) return;
	projectGroupsState.dialog = { mode: 'rename', groupId, projectIds: [], name: group.name, onDone: null };
}

export function closeProjectGroupDialog(): void {
	projectGroupsState.dialog = { mode: null, groupId: null, projectIds: [], name: '', onDone: null };
}

export function submitProjectGroupDialog(name: string): void {
	const { mode, groupId, projectIds, onDone } = projectGroupsState.dialog;
	if (mode === 'create') {
		createProjectGroup(name, projectIds);
	} else if (mode === 'rename' && groupId) {
		renameProjectGroup(groupId, name);
	}
	closeProjectGroupDialog();
	onDone?.();
}

// ========================================
// "Move to group" picker
// ========================================

/** Open the group picker at a point for one project or a selection. */
export function openProjectGroupPicker(
	projectIds: (string | undefined)[],
	x: number,
	y: number,
	onDone?: () => void
): void {
	const ids = projectIds.filter((id): id is string => Boolean(id));
	if (ids.length === 0) return;
	projectGroupsState.picker = { projectIds: ids, x, y, onDone: onDone ?? null };
}

export function closeProjectGroupPicker(): void {
	projectGroupsState.picker = null;
}

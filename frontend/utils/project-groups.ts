/**
 * Pure list math behind the sidebar's project groups.
 *
 * A group is a named, collapsible bucket of projects ("Office A", "Client B").
 * One level only, and a project belongs to at most one group. Two groups are
 * built in and always exist: "No group" (projects in no user group) and
 * "Archived" (archived projects). They live in the same ordered list as the
 * user's groups — so they fold, reorder, and take drops like any other — but
 * cannot be renamed or deleted, and their members are derived rather than
 * stored: an archived project keeps its user group, so restoring it puts it
 * back where it was.
 *
 * Like the pin/archive math in `project-list.ts`, every function returns new
 * arrays and never mutates its inputs, so the store stays a thin holder of
 * the results.
 */

export interface ProjectGroup {
	id: string;
	name: string;
	collapsed: boolean;
	projectIds: string[];
}

export interface ProjectSection<T> {
	group: ProjectGroup;
	projects: T[];
}

export const UNGROUPED_ID = '__ungrouped';
export const ARCHIVED_ID = '__archived';

const BUILTIN_NAMES: Record<string, string> = {
	[UNGROUPED_ID]: 'No group',
	[ARCHIVED_ID]: 'Archived'
};

/** Built-ins as they first appear: "No group" open, "Archived" folded, both last. */
const BUILTIN_DEFAULTS: ProjectGroup[] = [
	{ id: UNGROUPED_ID, name: BUILTIN_NAMES[UNGROUPED_ID], collapsed: false, projectIds: [] },
	{ id: ARCHIVED_ID, name: BUILTIN_NAMES[ARCHIVED_ID], collapsed: true, projectIds: [] }
];

export function isBuiltinGroup(groupId: string | null | undefined): boolean {
	return Boolean(groupId && groupId in BUILTIN_NAMES);
}

/**
 * Read groups back from saved state. Anything malformed is dropped, a project
 * claimed by two groups stays only in the first — one project, one group,
 * whatever an older client or a hand-edit left behind — and the built-ins are
 * always present, with their fixed names and no stored members.
 */
export function normalizeGroups(raw: unknown): ProjectGroup[] {
	const entries = Array.isArray(raw) ? raw : [];
	const seenGroups = new Set<string>();
	const seenProjects = new Set<string>();
	const groups: ProjectGroup[] = [];
	for (const entry of entries) {
		if (!entry || typeof entry !== 'object') continue;
		const { id, name, collapsed, projectIds } = entry as Record<string, unknown>;
		if (typeof id !== 'string' || !id || seenGroups.has(id)) continue;
		if (isBuiltinGroup(id)) {
			seenGroups.add(id);
			groups.push({ id, name: BUILTIN_NAMES[id], collapsed: collapsed === true, projectIds: [] });
			continue;
		}
		if (typeof name !== 'string' || !name.trim()) continue;
		seenGroups.add(id);
		const ids = Array.isArray(projectIds)
			? projectIds.filter((pid): pid is string => typeof pid === 'string' && Boolean(pid) && !seenProjects.has(pid))
			: [];
		for (const pid of ids) seenProjects.add(pid);
		groups.push({ id, name: name.trim(), collapsed: collapsed === true, projectIds: [...new Set(ids)] });
	}
	for (const builtin of BUILTIN_DEFAULTS) {
		if (!seenGroups.has(builtin.id)) groups.push({ ...builtin });
	}
	return groups;
}

/** The user group holding a project; built-ins never match. */
export function findGroupOf(groups: ProjectGroup[], projectId: string | undefined): ProjectGroup | undefined {
	if (!projectId) return undefined;
	return groups.find((group) => !isBuiltinGroup(group.id) && group.projectIds.includes(projectId));
}

/** Which section a project shows in: Archived wins over its user group. */
export function sectionIdOf(groups: ProjectGroup[], projectId: string | undefined, archived: boolean): string {
	if (archived) return ARCHIVED_ID;
	return findGroupOf(groups, projectId)?.id ?? UNGROUPED_ID;
}

/**
 * Move projects into a user group, or out of every group with `null` (or the
 * "No group" id). They leave whatever group held them first, so membership
 * stays exclusive. Archiving is not done here — see the store.
 */
export function assignToGroup(
	groups: ProjectGroup[],
	projectIds: (string | undefined)[],
	groupId: string | null
): ProjectGroup[] {
	const ids = [...new Set(projectIds.filter((id): id is string => Boolean(id)))];
	if (ids.length === 0) return groups;
	const target = isBuiltinGroup(groupId) ? null : groupId;
	return groups.map((group) => {
		if (isBuiltinGroup(group.id)) return group;
		const kept = group.projectIds.filter((id) => !ids.includes(id));
		return group.id === target ? { ...group, projectIds: [...kept, ...ids] } : { ...group, projectIds: kept };
	});
}

/**
 * Add a new user group after the last user group, so it lands above the
 * built-ins while they still sit at the bottom.
 */
export function insertGroup(groups: ProjectGroup[], group: ProjectGroup): ProjectGroup[] {
	let at = 0;
	groups.forEach((g, i) => {
		if (!isBuiltinGroup(g.id)) at = i + 1;
	});
	return [...groups.slice(0, at), group, ...groups.slice(at)];
}

/** Where a group can be sent: past its neighbour, or straight to either end. */
export type GroupMove = 'up' | 'down' | 'top' | 'bottom';

/** Put a group in the place another one holds; the ones in between shift over. */
export function placeGroup(groups: ProjectGroup[], groupId: string, targetId: string): ProjectGroup[] {
	const from = groups.findIndex((group) => group.id === groupId);
	const to = groups.findIndex((group) => group.id === targetId);
	if (from === -1 || to === -1 || from === to) return groups;
	const next = [...groups];
	const [group] = next.splice(from, 1);
	next.splice(to, 0, group);
	return next;
}

/**
 * Move a group relative to the ones on screen. An empty built-in is hidden but
 * keeps its place in the list, so stepping by stored position would trade
 * places with something the user cannot see and look like nothing happened.
 * A move past either end is a no-op.
 */
export function moveGroup(
	groups: ProjectGroup[],
	groupId: string,
	move: GroupMove,
	visibleIds: string[] = groups.map((group) => group.id)
): ProjectGroup[] {
	const shown = groups.map((group) => group.id).filter((id) => visibleIds.includes(id));
	const at = shown.indexOf(groupId);
	if (at === -1) return groups;
	const to = { up: at - 1, down: at + 1, top: 0, bottom: shown.length - 1 }[move];
	const target = shown[to];
	return target ? placeGroup(groups, groupId, target) : groups;
}

/** Fold or unfold the given groups; the rest keep their state. */
export function setCollapsed(groups: ProjectGroup[], groupIds: string[], collapsed: boolean): ProjectGroup[] {
	if (!groups.some((group) => groupIds.includes(group.id) && group.collapsed !== collapsed)) return groups;
	return groups.map((group) => (groupIds.includes(group.id) ? { ...group, collapsed } : group));
}

/**
 * Split an already-ordered project list into one section per group, in the
 * stored group order — built-ins included. Empty sections are kept (a fresh
 * group must be visible and droppable); callers decide what to hide. Projects
 * keep the order they came in — the user's drag order with pins first.
 */
export function groupSections<T extends { id?: string }>(
	projects: T[],
	groups: ProjectGroup[],
	isArchived: (projectId: string | undefined) => boolean
): ProjectSection<T>[] {
	const bySection = new Map<string, T[]>(groups.map((group) => [group.id, []]));
	for (const project of projects) {
		bySection.get(sectionIdOf(groups, project.id, isArchived(project.id)))?.push(project);
	}
	return groups.map((group) => ({ group, projects: bySection.get(group.id)! }));
}

/** Short label for a group in the icon-only sidebar. */
export function groupInitials(name: string): string {
	const words = name.trim().split(/[\s\-_]+/).filter(Boolean);
	if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
	return name.trim().substring(0, 2).toUpperCase();
}

/**
 * A fresh group id. `crypto.randomUUID` only exists in secure contexts —
 * remote access over plain http on a LAN IP is not one — so keep a fallback.
 */
export function newGroupId(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

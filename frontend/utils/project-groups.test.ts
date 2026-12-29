import { describe, expect, test } from 'bun:test';
import {
	ARCHIVED_ID,
	UNGROUPED_ID,
	assignToGroup,
	findGroupOf,
	groupInitials,
	groupSections,
	insertGroup,
	isBuiltinGroup,
	moveGroup,
	normalizeGroups,
	placeGroup,
	sectionIdOf,
	setCollapsed,
	type ProjectGroup
} from './project-groups';

const group = (id: string, projectIds: string[] = [], name = id): ProjectGroup => ({
	id,
	name,
	collapsed: false,
	projectIds
});

const userGroups = (groups: ProjectGroup[]) => groups.filter((g) => !isBuiltinGroup(g.id));

describe('normalizeGroups', () => {
	test('always adds the built-ins: No group open, Archived folded, both last', () => {
		const result = normalizeGroups(null);
		expect(result.map((g) => [g.id, g.name, g.collapsed])).toEqual([
			[UNGROUPED_ID, 'No group', false],
			[ARCHIVED_ID, 'Archived', true]
		]);
	});

	test('keeps stored built-in position and fold, but fixes name and members', () => {
		const result = normalizeGroups([
			{ id: ARCHIVED_ID, name: 'Hacked', collapsed: false, projectIds: ['p'] },
			{ id: 'a', name: 'A' }
		]);
		expect(result.map((g) => g.id)).toEqual([ARCHIVED_ID, 'a', UNGROUPED_ID]);
		expect(result[0]).toEqual({ id: ARCHIVED_ID, name: 'Archived', collapsed: false, projectIds: [] });
	});

	test('drops malformed entries', () => {
		const result = userGroups(
			normalizeGroups([null, { id: 'a' }, { name: 'B' }, { id: 'c', name: '  ' }, { id: 'd', name: ' D ', projectIds: ['p', 1] }])
		);
		expect(result).toEqual([{ id: 'd', name: 'D', collapsed: false, projectIds: ['p'] }]);
	});

	test('keeps a project only in the first group that claims it', () => {
		const result = userGroups(
			normalizeGroups([
				{ id: 'a', name: 'A', projectIds: ['p', 'q'] },
				{ id: 'b', name: 'B', collapsed: true, projectIds: ['q', 'r'] }
			])
		);
		expect(result.map((g) => g.projectIds)).toEqual([['p', 'q'], ['r']]);
		expect(result[1].collapsed).toBe(true);
	});
});

describe('assignToGroup', () => {
	test('moves projects out of their old group into the target', () => {
		const groups = [group('a', ['p', 'q']), group('b', ['r'])];
		const result = assignToGroup(groups, ['q'], 'b');
		expect(result.map((g) => g.projectIds)).toEqual([['p'], ['r', 'q']]);
		expect(groups[0].projectIds).toEqual(['p', 'q']);
	});

	test('null or a built-in id removes projects from every group, built-ins stay empty', () => {
		const groups = normalizeGroups([{ id: 'a', name: 'A', projectIds: ['p', 'q'] }]);
		for (const target of [null, UNGROUPED_ID, ARCHIVED_ID]) {
			const result = assignToGroup(groups, ['p', undefined], target);
			expect(result.find((g) => g.id === 'a')?.projectIds).toEqual(['q']);
			expect(result.filter((g) => isBuiltinGroup(g.id)).every((g) => g.projectIds.length === 0)).toBe(true);
		}
	});

	test('re-assigning to the same group does not duplicate', () => {
		const result = assignToGroup([group('a', ['p'])], ['p', 'p'], 'a');
		expect(result[0].projectIds).toEqual(['p']);
	});
});

describe('insertGroup', () => {
	test('lands after the last user group, above trailing built-ins', () => {
		const groups = normalizeGroups([{ id: 'a', name: 'A' }]);
		expect(insertGroup(groups, group('n')).map((g) => g.id)).toEqual(['a', 'n', UNGROUPED_ID, ARCHIVED_ID]);
	});

	test('goes first when there are only built-ins', () => {
		expect(insertGroup(normalizeGroups([]), group('n')).map((g) => g.id)).toEqual(['n', UNGROUPED_ID, ARCHIVED_ID]);
	});
});

const ids = (groups: ProjectGroup[]) => groups.map((g) => g.id);

describe('moveGroup', () => {
	test('swaps with the neighbour and ignores moves past the ends', () => {
		const groups = [group('a'), group('b'), group('c')];
		expect(ids(moveGroup(groups, 'b', 'up'))).toEqual(['b', 'a', 'c']);
		expect(ids(moveGroup(groups, 'b', 'down'))).toEqual(['a', 'c', 'b']);
		expect(moveGroup(groups, 'c', 'down')).toBe(groups);
		expect(moveGroup(groups, 'a', 'up')).toBe(groups);
	});

	test('goes straight to either end while preserving the others', () => {
		const groups = [group('a'), group('b'), group('c')];
		expect(ids(moveGroup(groups, 'c', 'top'))).toEqual(['c', 'a', 'b']);
		expect(ids(moveGroup(groups, 'a', 'bottom'))).toEqual(['b', 'c', 'a']);
	});

	test('keeps the same array when the group is missing or already at that end', () => {
		const groups = [group('a'), group('b')];
		expect(moveGroup(groups, 'a', 'top')).toBe(groups);
		expect(moveGroup(groups, 'b', 'bottom')).toBe(groups);
		expect(moveGroup(groups, 'missing', 'top')).toBe(groups);
	});

	test('steps over hidden groups instead of trading places with them', () => {
		const groups = normalizeGroups([{ id: 'a', name: 'A' }, { id: UNGROUPED_ID }, { id: 'b', name: 'B' }]);
		const visible = ['a', 'b'];
		expect(ids(moveGroup(groups, 'b', 'up', visible))).toEqual(['b', 'a', UNGROUPED_ID, ARCHIVED_ID]);
		expect(ids(moveGroup(groups, 'a', 'down', visible))).toEqual([UNGROUPED_ID, 'b', 'a', ARCHIVED_ID]);
		expect(moveGroup(groups, 'b', 'down', visible)).toBe(groups);
		expect(moveGroup(groups, 'b', 'bottom', visible)).toBe(groups);
	});
});

describe('placeGroup', () => {
	test('takes the place of the target in both directions', () => {
		const groups = [group('a'), group('b'), group('c'), group('d')];
		expect(ids(placeGroup(groups, 'a', 'c'))).toEqual(['b', 'c', 'a', 'd']);
		expect(ids(placeGroup(groups, 'd', 'b'))).toEqual(['a', 'd', 'b', 'c']);
	});

	test('keeps the same array for itself or an unknown group', () => {
		const groups = [group('a'), group('b')];
		expect(placeGroup(groups, 'a', 'a')).toBe(groups);
		expect(placeGroup(groups, 'a', 'missing')).toBe(groups);
		expect(placeGroup(groups, 'missing', 'a')).toBe(groups);
	});
});

describe('setCollapsed', () => {
	test('folds only the given groups and keeps the array when nothing changes', () => {
		const groups = [group('a'), group('b'), group('c')];
		const folded = setCollapsed(groups, ['a', 'c'], true);
		expect(folded.map((g) => g.collapsed)).toEqual([true, false, true]);
		expect(groups[0].collapsed).toBe(false);
		expect(setCollapsed(folded, ['a'], true)).toBe(folded);
		expect(setCollapsed(groups, [], true)).toBe(groups);
	});
});

describe('groupSections / sectionIdOf', () => {
	test('splits in group order; archived wins over its user group', () => {
		const groups = normalizeGroups([
			{ id: 'b', name: 'B', projectIds: ['s', 'p'] },
			{ id: ARCHIVED_ID, name: 'Archived' },
			{ id: 'a', name: 'A', projectIds: ['t'] }
		]);
		const projects = [{ id: 'p' }, { id: 'q' }, { id: 'r' }, { id: 's' }, { id: 't' }];
		const archived = new Set(['s', 'r']);
		const sections = groupSections(projects, groups, (id) => archived.has(id ?? ''));
		expect(sections.map((s) => [s.group.id, s.projects.map((p) => p.id)])).toEqual([
			['b', ['p']],
			[ARCHIVED_ID, ['r', 's']],
			['a', ['t']],
			[UNGROUPED_ID, ['q']]
		]);
	});

	test('sectionIdOf resolves archived, user group, then No group', () => {
		const groups = normalizeGroups([{ id: 'a', name: 'A', projectIds: ['p'] }]);
		expect(sectionIdOf(groups, 'p', true)).toBe(ARCHIVED_ID);
		expect(sectionIdOf(groups, 'p', false)).toBe('a');
		expect(sectionIdOf(groups, 'x', false)).toBe(UNGROUPED_ID);
	});
});

describe('findGroupOf / groupInitials', () => {
	test('finds the owning user group, never a built-in', () => {
		expect(findGroupOf([group('a', ['p'])], 'p')?.id).toBe('a');
		expect(findGroupOf([group(UNGROUPED_ID, ['p'])], 'p')).toBeUndefined();
		expect(findGroupOf([group('a', ['p'])], undefined)).toBeUndefined();
	});

	test('two words take first letters, one word takes two letters', () => {
		expect(groupInitials('Office Jakarta')).toBe('OJ');
		expect(groupInitials('client-b')).toBe('CB');
		expect(groupInitials('personal')).toBe('PE');
	});
});

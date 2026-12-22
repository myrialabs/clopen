/**
 * The worktree cleanup says why it kept what it kept, instead of a button that
 * reads "Clean" while worktrees exist. Uses worktree records that exist only in
 * memory: the test database is opened only to look them up, and nothing is
 * written to it or to disk.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { closeDatabase, initializeDatabase } from '$backend/database';
import type { Worktree } from '$shared/types/database/schema';
import { staleWorktrees, type WorktreeDir } from './worktrees';

const DAY = 24 * 60 * 60_000;

function dir(id: string, openedDaysAgo: number): WorktreeDir {
	const at = new Date(Date.now() - openedDaysAgo * DAY).toISOString();
	const worktree = {
		id, project_id: 'project', name: id, slug: id, path: `/nowhere/${id}`, status: 'active',
		clone_mode: 'reflink', base_tree: '{}', created_by: null, created_at: at, last_opened_at: at, last_applied_at: null
	} as unknown as Worktree;
	return { path: worktree.path, bytes: 1000, worktree, projectId: 'project' };
}

beforeAll(async () => {
	await initializeDatabase();
});

afterAll(() => {
	closeDatabase();
});

describe('staleWorktrees', () => {
	it('keeps recent, running and uncountable worktrees and counts each reason', async () => {
		// `old` has no row in the database, so its changes cannot be counted —
		// which must keep it, never read as "nothing to apply".
		const { stale, held } = await staleWorktrees([dir('recent', 1), dir('running', 100), dir('old', 100)], {
			olderThanDays: 30,
			activeChatWorktrees: new Set(['running']),
			fresh: true
		});
		expect(stale).toEqual([]);
		expect(held).toEqual({ pending: 0, unknown: 1, recent: 1, running: 1 });
	});

	it('only looks at the project asked for', async () => {
		const { held } = await staleWorktrees([dir('recent', 1)], { olderThanDays: 30, projectId: 'other', activeChatWorktrees: new Set() });
		expect(held).toEqual({ pending: 0, unknown: 0, recent: 0, running: 0 });
	});
});

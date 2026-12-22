/**
 * Worktrees: full copies of a project under `worktrees/<project id>/<slug>`.
 *
 * Folders with no worktree row are leftovers (a removal interrupted half-way, or
 * a project folder emptied of worktrees) and nothing can open them again. A
 * worktree that has a row is the user's work and is only ever removed through
 * `removeWorktree`. The cleanup takes only those with nothing that differs from
 * the main tree — a worktree with changes not yet applied is never a cleanup
 * candidate, whatever its age. Deleting one with changes is the user's call,
 * one worktree at a time, from its own row (`deleteWorktreeFromStorage`).
 *
 * Sizes: a reflinked worktree's files report their full allocation although
 * most of their blocks are shared with the project (see fs-size.ts), so what
 * it measures is what deleting it frees AT MOST. Removals report what the disk
 * actually gained.
 *
 * Counting pending changes hashes the whole worktree against the project — a
 * few hundred megabytes each. Estimates reuse a count for a while; a removal
 * always counts again.
 */

import fs from 'node:fs/promises';
import { join } from 'node:path';
import { projectQueries, worktreeQueries } from '$backend/database/queries';
import { getWorktreesRootDir, pendingChangeCountOrNull, removeWorktree } from '$backend/worktrees';
import type { Worktree } from '$shared/types/database/schema';
import type { StorageWorktreeEntry } from '$shared/types/storage';
import { diskFreedBy, measurePath } from './fs-size';

const DAY_MS = 24 * 60 * 60_000;
/** How long an estimate may reuse a pending-change count. */
const PENDING_CACHE_MS = 10 * 60_000;

const pendingCache = new Map<string, { count: number | null; at: number }>();

/**
 * Changes a worktree has not applied. `fresh` skips the cache — anything that
 * deletes on the answer asks for a fresh one.
 */
export async function pendingChanges(worktreeId: string, options: { fresh?: boolean } = {}): Promise<number | null> {
	const cached = pendingCache.get(worktreeId);
	if (!options.fresh && cached && Date.now() - cached.at < PENDING_CACHE_MS) return cached.count;
	const count = await pendingChangeCountOrNull(worktreeId);
	pendingCache.set(worktreeId, { count, at: Date.now() });
	return count;
}

export function forgetPendingChanges(worktreeId?: string): void {
	if (worktreeId) pendingCache.delete(worktreeId);
	else pendingCache.clear();
}

export interface WorktreeDir {
	path: string;
	bytes: number;
	worktree: Worktree | null;
	projectId: string | null;
}

/**
 * Every folder under the worktrees root. `projectId` narrows the walk to that
 * project's folder (`worktrees/<project id>/`), so pricing one project's
 * worktrees does not measure every other project's.
 */
export async function listWorktreeDirs(signal?: AbortSignal, projectId?: string | null): Promise<WorktreeDir[]> {
	const root = getWorktreesRootDir();
	const byPath = new Map<string, Worktree>();
	for (const project of projectQueries.getAll()) {
		for (const worktree of worktreeQueries.getByProjectId(project.id)) byPath.set(worktree.path, worktree);
	}

	const dirs: WorktreeDir[] = [];
	let projectDirs: import('node:fs').Dirent[];
	try {
		projectDirs = await fs.readdir(root, { withFileTypes: true });
	} catch {
		return dirs;
	}
	for (const projectDir of projectDirs) {
		if (signal?.aborted) break;
		if (!projectDir.isDirectory()) continue;
		if (projectId && projectDir.name !== projectId) continue;
		const projectPath = join(root, projectDir.name);
		const children = await fs.readdir(projectPath, { withFileTypes: true }).catch(() => []);
		if (children.length === 0) {
			dirs.push({ path: projectPath, bytes: (await measurePath(projectPath)).bytes, worktree: null, projectId: null });
			continue;
		}
		for (const child of children) {
			if (!child.isDirectory()) continue;
			const path = join(projectPath, child.name);
			const worktree = byPath.get(path) ?? null;
			dirs.push({
				path,
				bytes: (await measurePath(path, signal)).bytes,
				worktree,
				projectId: worktree?.project_id ?? null
			});
		}
	}
	return dirs;
}

export function orphanWorktreeDirs(dirs: WorktreeDir[]): WorktreeDir[] {
	return dirs.filter(dir => !dir.worktree);
}

export async function removeWorktreeDirs(dirs: WorktreeDir[]): Promise<{ freedBytes: number; removed: number }> {
	const leftovers = dirs.filter(dir => !dir.worktree);
	if (leftovers.length === 0) return { freedBytes: 0, removed: 0 };
	const upTo = leftovers.reduce((total, dir) => total + dir.bytes, 0);
	const { freedBytes, result: removed } = await diskFreedBy(getWorktreesRootDir(), upTo, async () => {
		let count = 0;
		for (const dir of leftovers) {
			await fs.rm(dir.path, { recursive: true, force: true });
			count++;
		}
		return count;
	});
	return { freedBytes, removed };
}

/** Why worktrees that exist were not cleanup candidates. */
export interface WorktreeHolds {
	pending: number;
	unknown: number;
	recent: number;
	running: number;
}

/**
 * Worktrees unopened for `olderThanDays` with nothing left to apply, and no chat
 * of theirs running — plus a count of why the others were kept.
 */
export async function staleWorktrees(
	dirs: WorktreeDir[],
	options: { olderThanDays: number; projectId?: string | null; activeChatWorktrees: Set<string>; fresh?: boolean }
): Promise<{ stale: WorktreeDir[]; held: WorktreeHolds }> {
	const cutoff = Date.now() - options.olderThanDays * DAY_MS;
	const stale: WorktreeDir[] = [];
	const held: WorktreeHolds = { pending: 0, unknown: 0, recent: 0, running: 0 };
	for (const dir of dirs) {
		const worktree = dir.worktree;
		if (!worktree) continue;
		if (options.projectId && worktree.project_id !== options.projectId) continue;
		if (options.activeChatWorktrees.has(worktree.id)) {
			held.running++;
			continue;
		}
		const lastUsed = Date.parse(worktree.last_opened_at ?? worktree.created_at);
		if (!Number.isFinite(lastUsed) || lastUsed >= cutoff) {
			held.recent++;
			continue;
		}
		const pending = await pendingChanges(worktree.id, { fresh: options.fresh });
		if (pending === null) {
			held.unknown++;
			continue;
		}
		if (pending > 0) {
			held.pending++;
			continue;
		}
		stale.push(dir);
	}
	return { stale, held };
}

/** Whether a worktree was cloned with shared blocks. */
export function isReflinked(worktree: Worktree): boolean {
	return worktree.clone_mode === 'reflink';
}

export async function removeWorktrees(dirs: WorktreeDir[]): Promise<{ freedBytes: number; removed: number }> {
	const rows = dirs.filter(dir => dir.worktree);
	if (rows.length === 0) return { freedBytes: 0, removed: 0 };
	const upTo = rows.reduce((total, dir) => total + dir.bytes, 0);
	const { freedBytes, result: removed } = await diskFreedBy(getWorktreesRootDir(), upTo, async () => {
		let count = 0;
		for (const dir of rows) {
			await removeWorktree(dir.worktree!.id);
			forgetPendingChanges(dir.worktree!.id);
			count++;
		}
		return count;
	});
	return { freedBytes, removed };
}

/** A project's worktrees as Storage lists them, with what each holds back. */
export async function listProjectWorktrees(projectId: string, running: Set<string>): Promise<StorageWorktreeEntry[]> {
	const dirs = (await listWorktreeDirs(undefined, projectId)).filter(dir => dir.worktree?.project_id === projectId);
	const entries: StorageWorktreeEntry[] = [];
	for (const dir of dirs) {
		const worktree = dir.worktree!;
		entries.push({
			id: worktree.id,
			projectId,
			name: worktree.name,
			path: worktree.path,
			bytes: dir.bytes,
			reflinked: isReflinked(worktree),
			createdAt: worktree.created_at,
			lastOpenedAt: worktree.last_opened_at ?? null,
			pendingChanges: await pendingChanges(worktree.id),
			sessionCount: worktreeQueries.countSessions(worktree.id),
			running: running.has(worktree.id)
		});
	}
	return entries.sort((a, b) => b.bytes - a.bytes);
}

/**
 * Delete one worktree the user picked, changes and all. Refused while a chat in
 * it is streaming. Reports what the disk gained.
 */
export async function deleteWorktreeFromStorage(worktreeId: string, running: Set<string>): Promise<{ freedBytes: number; projectId: string }> {
	const worktree = worktreeQueries.getById(worktreeId);
	if (!worktree) throw new Error('Worktree not found');
	if (running.has(worktree.id)) throw new Error('A chat in this worktree is running. Stop it first.');
	const upTo = (await measurePath(worktree.path)).bytes;
	const { freedBytes } = await diskFreedBy(getWorktreesRootDir(), upTo, () => removeWorktree(worktree.id));
	forgetPendingChanges(worktree.id);
	return { freedBytes, projectId: worktree.project_id };
}

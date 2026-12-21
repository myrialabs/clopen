/**
 * Embedded repositories that should not have been repositories.
 *
 * A project generator (or an AI, or a stray `git init`) can leave a `.git` with
 * no commits inside a folder of the project. Git then treats that folder as a
 * separate repository: `git add` in the project refuses it outright, and its
 * files can never be committed with the rest. Making the folder ordinary again
 * means taking its `.git` away — which is only offered while there is no commit
 * in it, and even then the directory is moved to a backup rather than deleted.
 */

import { cp, lstat, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { debug } from '$shared/utils/logger';
import { getClopenDir } from '../utils/paths';
import { execGit } from './git-executor';
import { findNestedRepoPaths, findSubmodulePaths, invalidateRepoSet } from './nested-repos';

/** Whether `repoPath` is a repository of its own that has never held a commit. */
export async function isRepoWithoutHistory(repoPath: string): Promise<boolean> {
	// A `.git` file belongs to a worktree or a submodule: its real git dir lives
	// elsewhere, and moving the pointer would only break it.
	const gitDir = await lstat(path.join(repoPath, '.git')).catch(() => null);
	if (!gitDir?.isDirectory()) return false;

	const [head, refs] = await Promise.all([
		execGit(['rev-parse', '--verify', '--quiet', 'HEAD'], repoPath, { okExitCodes: [1] }),
		execGit(['rev-list', '--max-count=1', '--all'], repoPath)
	]);
	// Anything unreadable counts as history: the safe answer is to leave it be.
	return head.exitCode === 1 && refs.exitCode === 0 && refs.stdout.trim() === '';
}

/**
 * Turn an empty embedded repository back into an ordinary folder of the
 * project. Returns where its `.git` was moved to.
 */
export async function joinParentRepo(root: string, repoPath: string): Promise<string> {
	const target = path.resolve(repoPath);
	const nested = await findNestedRepoPaths(root);
	if (target === path.resolve(root) || !nested.some((candidate) => path.resolve(candidate) === target)) {
		throw new Error('That folder is not a repository inside this project.');
	}
	const relPath = path.relative(root, target).replace(/\\/g, '/');
	if ((await findSubmodulePaths(root)).has(relPath)) {
		throw new Error(`${relPath} is a submodule of this project, so it has to stay a repository of its own.`);
	}
	if (!(await isRepoWithoutHistory(target))) {
		throw new Error(`${relPath} already has commits of its own, so it was left as it is.`);
	}

	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const backupRoot = path.join(getClopenDir(), 'backups', 'git');
	const backupPath = path.join(backupRoot, `${path.basename(target)}-${stamp}-${crypto.randomUUID().slice(0, 8)}`);
	const gitDir = path.join(target, '.git');
	await mkdir(backupRoot, { recursive: true });
	try {
		await rename(gitDir, backupPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
		// The project lives on another drive: copy first, remove only after.
		await cp(gitDir, backupPath, { recursive: true });
		await rm(gitDir, { recursive: true, force: true });
	}
	invalidateRepoSet(root);
	debug.log('git', `Moved ${gitDir} to ${backupPath}`);
	return backupPath;
}

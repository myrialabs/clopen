import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execGit } from './git-executor';
import { gitService } from './git-service';

/** Syncing a branch that is not the one checked out. */

let base: string;
let work: string;
let other: string;

async function git(cwd: string, ...args: string[]) {
	const result = await execGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], cwd);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
	return result.stdout.trim();
}
const commit = (cwd: string, message: string) => git(cwd, 'commit', '--allow-empty', '-m', message);
const branch = async (name: string) => (await gitService.getBranches(work, 'origin')).local.find((b) => b.name === name);

beforeEach(async () => {
	base = await mkdtemp(path.join(tmpdir(), 'clopen-sync-'));
	work = path.join(base, 'work');
	other = path.join(base, 'other');
	await git(base, 'init', '--bare', '-b', 'main', 'remote.git');
	await git(base, 'clone', 'remote.git', 'work');
	await git(work, 'checkout', '-b', 'main').catch(() => {});
	await commit(work, 'one');
	await git(work, 'push', '-u', 'origin', 'main');
	await git(work, 'checkout', '-b', 'feat');
	await git(work, 'push', '-u', 'origin', 'feat');
	await git(work, 'checkout', 'main');
	await git(base, 'clone', 'remote.git', 'other');
	await git(other, 'checkout', 'feat');
});
afterEach(() => rm(base, { recursive: true, force: true }));

test('ahead and behind are reported for every branch, and follow new commits', async () => {
	expect(await branch('feat')).toMatchObject({ ahead: 0, behind: 0 });
	await commit(other, 'theirs');
	await git(other, 'push');
	await git(work, 'checkout', 'feat');
	await commit(work, 'mine');
	await git(work, 'checkout', 'main');
	expect(await branch('feat')).toMatchObject({ ahead: 1, behind: 0 });
	await git(work, 'fetch');
	expect(await branch('feat')).toMatchObject({ ahead: 1, behind: 1 });
});

test('pushing another branch sends that branch, not the checked-out one', async () => {
	await git(work, 'checkout', 'feat');
	const tip = await commit(work, 'mine').then(() => git(work, 'rev-parse', 'HEAD'));
	await git(work, 'checkout', 'main');
	await commit(work, 'not to be pushed');
	const mainOnRemote = await git(work, 'rev-parse', 'origin/main');

	expect(await gitService.push(work, 'origin', 'feat')).toMatchObject({ success: true });

	expect(await git(work, 'ls-remote', 'origin', 'refs/heads/feat')).toStartWith(tip);
	expect(await git(work, 'ls-remote', 'origin', 'refs/heads/main')).toStartWith(mainOnRemote);
});

describe('updateBranch', () => {
	test('fast-forwards without touching the working tree', async () => {
		await writeFile(path.join(other, 'new.txt'), 'new\n');
		await git(other, 'add', '-A');
		await commit(other, 'theirs');
		await git(other, 'push');

		expect(await gitService.updateBranch(work, 'feat')).toEqual({ source: 'origin/feat', updated: 1, ahead: 0, behind: 0 });
		expect(await git(work, 'rev-parse', 'feat')).toBe(await git(other, 'rev-parse', 'feat'));
		expect(await git(work, 'branch', '--show-current')).toBe('main');
		expect(existsSync(path.join(work, 'new.txt'))).toBe(false);
		expect((await branch('feat'))?.upstream).toBe('origin/feat');
		expect(await gitService.updateBranch(work, 'feat')).toMatchObject({ updated: 0, behind: 0 });
	});

	test('leaves a diverged branch alone', async () => {
		await commit(other, 'theirs');
		await git(other, 'push');
		await git(work, 'checkout', 'feat');
		await commit(work, 'mine');
		const tip = await git(work, 'rev-parse', 'feat');
		await git(work, 'checkout', 'main');
		expect(await gitService.updateBranch(work, 'feat')).toMatchObject({ updated: 0, ahead: 1, behind: 1 });
		expect(await git(work, 'rev-parse', 'feat')).toBe(tip);
	});

	test('refuses the checked-out branch', async () => {
		await commit(other, 'theirs');
		await git(other, 'push', 'origin', 'feat:main');
		await expect(gitService.updateBranch(work, 'main')).rejects.toThrow();
	});
});

test('the remote HEAD pointer is not counted as a branch', async () => {
	await git(work, 'remote', 'set-head', 'origin', 'main');
	expect((await gitService.getBranches(work)).remote.map((b) => b.name).sort()).toEqual(['origin/feat', 'origin/main']);
});

test('a repo without commits still lists the remote branches it fetched', async () => {
	const fresh = path.join(base, 'fresh');
	await git(base, 'init', '-b', 'main', 'fresh');
	await git(fresh, 'remote', 'add', 'origin', path.join(base, 'remote.git'));
	await git(fresh, 'fetch');
	const info = await gitService.getBranches(fresh);
	expect(info.current).toBe('main');
	expect(info.detached).toBeFalsy();
	expect(info.remote.map((b) => b.name).sort()).toEqual(['origin/feat', 'origin/main']);
});

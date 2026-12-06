import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execGit } from '$backend/git/git-executor';
import { cleanUpLocalBranch, dropRemoteTrackingRef, readPullRequestLocalState } from './merge-cleanup';

/**
 * Cleanup after a merge, against a real remote: a bare repository, the
 * workspace clone, and a second clone standing in for the provider landing
 * the squash commit on main.
 */

const savedEnv = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_SYSTEM };
beforeAll(() => {
	process.env.GIT_CONFIG_GLOBAL = '/dev/null';
	process.env.GIT_CONFIG_SYSTEM = '/dev/null';
});
afterAll(() => {
	if (savedEnv.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
	else process.env.GIT_CONFIG_GLOBAL = savedEnv.global;
	if (savedEnv.system === undefined) delete process.env.GIT_CONFIG_SYSTEM;
	else process.env.GIT_CONFIG_SYSTEM = savedEnv.system;
});

let root: string;
let local: string;
let other: string;

async function git(cwd: string, ...args: string[]) {
	const result = await execGit(args, cwd);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
	return result.stdout.trim();
}

async function configure(cwd: string) {
	await git(cwd, 'config', 'user.email', 'test@example.com');
	await git(cwd, 'config', 'user.name', 'Test');
	await git(cwd, 'config', 'commit.gpgsign', 'false');
}

async function commitFile(cwd: string, file: string, content: string, message: string) {
	await writeFile(path.join(cwd, file), content);
	await git(cwd, 'add', file);
	await git(cwd, 'commit', '-m', message);
}

async function exists(cwd: string, ref: string): Promise<boolean> {
	const result = await execGit(['rev-parse', '--verify', '--quiet', ref], cwd, { okExitCodes: [1] });
	return result.exitCode === 0;
}

/** The feature branch, pushed; returns its tip — what the pull request points at. */
async function pushFeature(): Promise<string> {
	await git(local, 'checkout', '-b', 'feat/x');
	await commitFile(local, 'x.txt', 'x\n', 'add x');
	await git(local, 'push', '-u', 'origin', 'feat/x');
	return git(local, 'rev-parse', 'HEAD');
}

/** What a squash merge on the provider leaves behind: one new commit on main. */
async function squashOnRemote() {
	await git(other, 'pull', 'origin', 'main');
	await commitFile(other, 'x.txt', 'x\n', 'add x (#1)');
	await git(other, 'push', 'origin', 'main');
}

const noEnv = async () => ({});

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'clopen-merge-cleanup-'));
	const bare = path.join(root, 'remote.git');
	await git(root, 'init', '--bare', '-b', 'main', bare);

	local = path.join(root, 'local');
	await git(root, 'clone', bare, local);
	await configure(local);
	await commitFile(local, 'base.txt', 'base\n', 'base');
	await git(local, 'push', '-u', 'origin', 'main');

	other = path.join(root, 'other');
	await git(root, 'clone', bare, other);
	await configure(other);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe('readPullRequestLocalState', () => {
	test('matches only when the local tip is the merged commit', async () => {
		const sha = await pushFeature();
		expect(await readPullRequestLocalState(local, 'feat/x', sha)).toEqual({
			branchExists: true,
			isCurrent: true,
			matchesHead: true,
			hasChanges: false
		});

		await commitFile(local, 'more.txt', 'more\n', 'local only');
		expect((await readPullRequestLocalState(local, 'feat/x', sha)).matchesHead).toBe(false);
	});

	test('reports a missing branch', async () => {
		const state = await readPullRequestLocalState(local, 'feat/nope', null);
		expect(state.branchExists).toBe(false);
		expect(state.matchesHead).toBe(false);
	});
});

describe('cleanUpLocalBranch', () => {
	test('switches to the base, fast-forwards it, and deletes the squashed head', async () => {
		const sha = await pushFeature();
		await squashOnRemote();

		const steps = await cleanUpLocalBranch({ cwd: local, head: 'feat/x', base: 'main', headSha: sha, envFor: noEnv });

		expect(steps.map((step) => step.status)).toEqual(['done', 'done', 'done']);
		expect(await git(local, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
		expect(await git(local, 'log', '-1', '--format=%s')).toBe('add x (#1)');
		expect(await exists(local, 'refs/heads/feat/x')).toBe(false);
	});

	test('keeps a head that has commits the pull request did not', async () => {
		const sha = await pushFeature();
		await commitFile(local, 'later.txt', 'later\n', 'not in the PR');
		await squashOnRemote();

		const steps = await cleanUpLocalBranch({ cwd: local, head: 'feat/x', base: 'main', headSha: sha, envFor: noEnv });

		expect(steps.at(-1)?.status).toBe('skipped');
		expect(await exists(local, 'refs/heads/feat/x')).toBe(true);
	});

	test('does not check out over uncommitted changes', async () => {
		const sha = await pushFeature();
		await writeFile(path.join(local, 'x.txt'), 'edited\n');

		const steps = await cleanUpLocalBranch({ cwd: local, head: 'feat/x', base: 'main', headSha: sha, envFor: noEnv });

		expect(steps).toHaveLength(1);
		expect(steps[0].status).toBe('skipped');
		expect(await git(local, 'symbolic-ref', '--short', 'HEAD')).toBe('feat/x');
		expect(await exists(local, 'refs/heads/feat/x')).toBe(true);
	});

	test('updates a base that is not checked out without touching the worktree', async () => {
		const sha = await pushFeature();
		await git(local, 'checkout', '-b', 'elsewhere', 'main');
		await squashOnRemote();

		const steps = await cleanUpLocalBranch({ cwd: local, head: 'feat/x', base: 'main', headSha: sha, envFor: noEnv });

		expect(steps.map((step) => step.status)).toEqual(['done', 'done']);
		expect(await git(local, 'symbolic-ref', '--short', 'HEAD')).toBe('elsewhere');
		expect(await git(local, 'log', '-1', '--format=%s', 'main')).toBe('add x (#1)');
		expect(await exists(local, 'refs/heads/feat/x')).toBe(false);
	});
});

describe('dropRemoteTrackingRef', () => {
	test('removes only the merged branch\'s tracking ref', async () => {
		await pushFeature();
		await dropRemoteTrackingRef(local, 'origin', 'feat/x');
		expect(await exists(local, 'refs/remotes/origin/feat/x')).toBe(false);
		expect(await exists(local, 'refs/remotes/origin/main')).toBe(true);
	});
});

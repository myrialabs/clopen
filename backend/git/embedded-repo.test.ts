import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execGit } from './git-executor';
import { gitService } from './git-service';
import { joinParentRepo } from './embedded-repo';
import { clearNestedRepoCache } from './nested-repos';

/** A project whose folder `server/` holds a repository of its own. */

let root: string;
let server: string;
const backups: string[] = [];

async function git(cwd: string, ...args: string[]) {
	const result = await execGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], cwd);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
	return result.stdout;
}

const pathsOf = (files: { path: string }[]) => files.map((f) => f.path).sort();
const nestedOf = async () => (await gitService.getBranches(root)).nested?.map((n) => n.relPath);

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'clopen-embedded-'));
	server = path.join(root, 'server');
	await git(root, 'init', '-b', 'main', '.');
	await mkdir(server);
	await git(server, 'init', '-b', 'main', '.');
	await writeFile(path.join(server, 'app.ex'), 'app\n');
	await writeFile(path.join(root, 'README.md'), 'readme\n');
	clearNestedRepoCache(root);
});

afterEach(async () => {
	clearNestedRepoCache(root);
	await rm(root, { recursive: true, force: true });
	for (const backup of backups.splice(0)) await rm(backup, { recursive: true, force: true });
});

describe('stageAll with an embedded repository', () => {
	test('stages everything else when the embedded repo has no commits', async () => {
		expect(await gitService.stageAll(root)).toEqual({ skipped: ['server'] });
		expect(pathsOf((await gitService.getStatus(root)).staged)).toEqual(['README.md']);
	});

	test('does not record a bare pointer when it has commits', async () => {
		await git(server, 'add', '-A');
		await git(server, 'commit', '-m', 'one');
		expect(await gitService.stageAll(root)).toEqual({ skipped: ['server'] });
		expect(pathsOf((await gitService.getStatus(root)).staged)).toEqual(['README.md']);
	});

	test('still stages deletions, and works when nothing else changed', async () => {
		await gitService.stageAll(root);
		await git(root, 'commit', '-m', 'one');
		expect(await gitService.stageAll(root)).toEqual({ skipped: ['server'] });
		await rm(path.join(root, 'README.md'));
		await gitService.stageAll(root);
		expect((await gitService.getStatus(root)).staged).toMatchObject([{ path: 'README.md', indexStatus: 'D' }]);
	});

	test('a pointer the project already tracks keeps moving', async () => {
		await git(server, 'add', '-A');
		await git(server, 'commit', '-m', 'one');
		await git(root, 'add', '-A');
		await git(root, 'commit', '-m', 'pointer');
		await git(server, 'commit', '--allow-empty', '-m', 'two');
		expect(await gitService.stageAll(root)).toEqual({ skipped: [] });
		expect(pathsOf((await gitService.getStatus(root)).staged)).toEqual(['server']);
	});
});

describe('which repositories the panel sees', () => {
	test('sub-repos are listed before the project has a commit, and while HEAD is detached', async () => {
		expect(await nestedOf()).toEqual(['server']);
		await gitService.stageAll(root);
		await git(root, 'commit', '-m', 'one');
		expect(await nestedOf()).toEqual(['server']);
		await git(root, 'checkout', '--detach');
		expect(await nestedOf()).toEqual(['server']);
	});

	test('each file is reported once, by the innermost repo', async () => {
		const inner = path.join(server, 'inner');
		await mkdir(inner);
		await git(inner, 'init', '-b', 'main', '.');
		await writeFile(path.join(inner, 'deep.txt'), 'deep\n');
		clearNestedRepoCache(root);
		expect(pathsOf((await gitService.getProjectStatus(root)).untracked)).toEqual([
			'README.md', 'server/app.ex', 'server/inner/deep.txt'
		]);
	});
});

describe('a project folder that only holds repositories', () => {
	let api: string;

	beforeEach(async () => {
		await rm(path.join(root, '.git'), { recursive: true, force: true });
		api = path.join(root, 'api');
		await mkdir(api);
		await git(api, 'init', '-b', 'main', '.');
		await writeFile(path.join(api, 'index.ts'), 'api\n');
		clearNestedRepoCache(root);
	});

	test('reports the changes of every repository inside it, and none of its own', async () => {
		const status = await gitService.getProjectStatus(root);
		expect(status).toMatchObject({ isRepo: true, rootIsRepo: false });
		expect(pathsOf(status.untracked)).toEqual(['api/index.ts', 'server/app.ex']);
		expect(await nestedOf()).toEqual(['api', 'server']);
	});

	test('is not a repository once nothing inside it is one', async () => {
		await rm(path.join(api, '.git'), { recursive: true, force: true });
		await rm(path.join(server, '.git'), { recursive: true, force: true });
		clearNestedRepoCache(root);
		expect(await gitService.getProjectStatus(root)).toMatchObject({ isRepo: false, rootIsRepo: false, untracked: [] });
	});
});

describe('joinParentRepo', () => {
	test('turns an empty repo into an ordinary folder and keeps its git data', async () => {
		expect((await gitService.getBranches(root)).nested?.[0].canJoinParent).toBe(true);

		const backup = await joinParentRepo(root, server);
		backups.push(backup);

		expect(existsSync(path.join(server, '.git'))).toBe(false);
		expect(existsSync(path.join(backup, 'HEAD'))).toBe(true);
		expect(await readFile(path.join(server, 'app.ex'), 'utf8')).toBe('app\n');
		expect(await nestedOf()).toBeUndefined();
		expect(await gitService.stageAll(root)).toEqual({ skipped: [] });
		expect(pathsOf((await gitService.getStatus(root)).staged)).toEqual(['README.md', 'server/app.ex']);
	});

	test('refuses a repo with commits, even ones on another branch', async () => {
		await git(server, 'add', '-A');
		await git(server, 'commit', '-m', 'one');
		await git(server, 'checkout', '--orphan', 'blank');
		expect((await gitService.getBranches(root)).nested?.[0].canJoinParent).toBeUndefined();
		await expect(joinParentRepo(root, server)).rejects.toThrow(/commits of its own/);
		expect(existsSync(path.join(server, '.git'))).toBe(true);
	});

	test('refuses the project itself and folders that are not repos', async () => {
		await expect(joinParentRepo(root, root)).rejects.toThrow(/not a repository inside/);
		await expect(joinParentRepo(root, path.join(root, 'nope'))).rejects.toThrow(/not a repository inside/);
		expect(existsSync(path.join(root, '.git'))).toBe(true);
	});
});

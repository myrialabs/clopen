import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execGit } from './git-executor';
import { parseDiff } from './git-parser';
import { gitService } from './git-service';

/** File names git quotes, or reads as a pattern, must behave like any other. */

let repo: string;

async function git(...args: string[]) {
	const result = await execGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], repo);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
	return result.stdout;
}
const write = (name: string, content: string) => writeFile(path.join(repo, name), content);
const read = (name: string) => readFile(path.join(repo, name), 'utf8');

beforeEach(async () => {
	repo = await mkdtemp(path.join(tmpdir(), 'clopen-names-'));
	await git('init', '-b', 'main', '.');
});
afterEach(() => rm(repo, { recursive: true, force: true }));

describe('names that look like patterns', () => {
	beforeEach(async () => {
		await write('[x].txt', 'old\n');
		await write('x.txt', 'old\n');
		await git('add', '-A');
		await git('commit', '-m', 'one');
		await write('[x].txt', 'new\n');
		await write('x.txt', 'new\n');
	});

	test('discarding one file leaves the file its name matches alone', async () => {
		await gitService.discardFile(repo, '[x].txt');
		expect(await read('[x].txt')).toBe('old\n');
		expect(await read('x.txt')).toBe('new\n');
	});

	test('staging, unstaging and diffing touch only the named file', async () => {
		await gitService.stageFile(repo, '[x].txt');
		expect((await gitService.getStatus(repo)).staged.map((f) => f.path)).toEqual(['[x].txt']);
		await gitService.stageFile(repo, 'x.txt');
		await gitService.unstageFile(repo, '[x].txt');
		expect((await gitService.getStatus(repo)).staged.map((f) => f.path)).toEqual(['x.txt']);
		expect((await gitService.getDiffUnstaged(repo, '[x].txt')).map((f) => f.newPath)).toEqual(['[x].txt']);
	});
});

describe.skipIf(process.platform === 'win32')('names git quotes', () => {
	for (const name of ['café.txt', '日本.txt', 'a -> b.txt', 'say "hi".txt', 'back\\slash.txt', 'with space.txt']) {
		test(`${name} can be staged, diffed and discarded`, async () => {
			await write(name, 'one\n');
			expect((await gitService.getStatus(repo)).untracked.map((f) => f.path)).toEqual([name]);
			await gitService.stageFile(repo, name);
			await git('commit', '-m', 'one');
			await write(name, 'two\n');
			expect((await gitService.getDiffUnstaged(repo)).map((f) => f.newPath)).toEqual([name]);
			await gitService.discardFile(repo, name);
			expect(await read(name)).toBe('one\n');
		});
	}

	test('a rename reports both names, whichever side is quoted', async () => {
		await write('plain.txt', 'some content that stays the same\n');
		await git('add', '-A');
		await git('commit', '-m', 'one');
		await git('mv', 'plain.txt', 'café.txt');
		expect((await gitService.getStatus(repo)).staged).toMatchObject([{ path: 'café.txt', oldPath: 'plain.txt', indexStatus: 'R' }]);
		expect(parseDiff(await git('diff', '--cached', '-M'))).toMatchObject([{ oldPath: 'plain.txt', newPath: 'café.txt' }]);
	});
});

test('Discard All works before the first commit', async () => {
	await write('a.txt', 'a\n');
	await gitService.discardAll(repo);
	expect(existsSync(path.join(repo, 'a.txt'))).toBe(false);
});

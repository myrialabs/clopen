import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execGit } from './git-executor';
import { gitService } from './git-service';

/** One path's history, blame and untracking, against a real repository. */

let repo: string;

async function git(...args: string[]) {
	const result = await execGit(args, repo);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
	return result.stdout;
}

async function commitAll(message: string, author = 'Test <test@example.com>') {
	await git('add', '-A');
	await git('commit', '-m', message, `--author=${author}`);
}

beforeEach(async () => {
	repo = await mkdtemp(path.join(tmpdir(), 'clopen-git-history-'));
	await git('init', '-b', 'main', '.');
	await git('config', 'user.email', 'test@example.com');
	await git('config', 'user.name', 'Test');
	await git('config', 'commit.gpgsign', 'false');
});

afterEach(async () => {
	await rm(repo, { recursive: true, force: true });
});

describe('getPathHistory', () => {
	test('follows a file across a rename and reports the names it had', async () => {
		await writeFile(path.join(repo, 'old.txt'), 'one\ntwo\nthree\nfour\n');
		await writeFile(path.join(repo, 'other.txt'), 'x\n');
		await commitAll('add old');
		await git('mv', 'old.txt', 'new.txt');
		await commitAll('rename');
		await writeFile(path.join(repo, 'new.txt'), 'one\ntwo\nthree\nfour\nfive\n');
		await commitAll('edit new');

		const { commits, hasMore } = await gitService.getPathHistory(repo, 'new.txt', false);
		expect(commits.map((commit) => commit.message)).toEqual(['edit new', 'rename', 'add old']);
		expect(commits[1].paths).toEqual(['old.txt', 'new.txt']);
		expect(commits[2].paths).toEqual(['old.txt']);
		expect(hasMore).toBe(false);
	});

	test('lists a folder\'s commits and pages them', async () => {
		await mkdir(path.join(repo, 'src'));
		for (const n of [1, 2, 3]) {
			await writeFile(path.join(repo, 'src', `f${n}.txt`), `${n}\n`);
			await commitAll(`src ${n}`);
		}
		await writeFile(path.join(repo, 'outside.txt'), 'x\n');
		await commitAll('outside');

		const first = await gitService.getPathHistory(repo, 'src', true, 2, 0);
		expect(first.commits.map((commit) => commit.message)).toEqual(['src 3', 'src 2']);
		expect(first.hasMore).toBe(true);
		const rest = await gitService.getPathHistory(repo, 'src', true, 2, 2);
		expect(rest.commits.map((commit) => commit.message)).toEqual(['src 1']);
	});

	test('is empty before the first commit', async () => {
		expect(await gitService.getPathHistory(repo, 'a.txt', false)).toEqual({ commits: [], hasMore: false });
	});
});

describe('getDiffCommit narrowed to paths', () => {
	test('shows only the followed file, a rename as one change', async () => {
		await writeFile(path.join(repo, 'old.txt'), 'one\ntwo\nthree\nfour\n');
		await writeFile(path.join(repo, 'other.txt'), 'x\n');
		await commitAll('add');
		await git('mv', 'old.txt', 'new.txt');
		await writeFile(path.join(repo, 'other.txt'), 'y\n');
		await commitAll('rename and edit other');
		const hash = (await git('rev-parse', 'HEAD')).trim();

		const narrowed = await gitService.getDiffCommit(repo, hash, ['old.txt', 'new.txt']);
		expect(narrowed.files.map((file) => file.newPath)).toEqual(['new.txt']);
		const whole = await gitService.getDiffCommit(repo, hash);
		expect(whole.files.length).toBe(2);
	});
});

describe('blame', () => {
	test('attributes each line, and the editor\'s unsaved lines to no commit', async () => {
		await writeFile(path.join(repo, 'a.txt'), 'first\n');
		await commitAll('one', 'Ada <ada@example.com>');
		await writeFile(path.join(repo, 'a.txt'), 'first\nsecond\n');
		await commitAll('two', 'Linus <linus@example.com>');

		const blame = await gitService.blame(repo, 'a.txt', 'first\nsecond\nunsaved\n');
		expect(blame).not.toBeNull();
		const authors = blame!.lines.map((index) => blame!.commits[index]);
		expect(authors.map((commit) => commit.uncommitted ? '-' : commit.author)).toEqual(['Ada', 'Linus', '-']);
		expect(authors[0].summary).toBe('one');
		expect(authors[1].authorEmail).toBe('linus@example.com');
		expect(authors[0].time).toBeGreaterThan(0);
	});

	test('returns null for a file git does not track', async () => {
		await writeFile(path.join(repo, 'a.txt'), 'a\n');
		await commitAll('one');
		await writeFile(path.join(repo, 'new.txt'), 'n\n');
		expect(await gitService.blame(repo, 'new.txt', 'n\n')).toBeNull();
	});
});

describe('isTracked / untrackPath', () => {
	test('takes a folder out of the index and leaves the files on disk', async () => {
		await mkdir(path.join(repo, 'build'));
		await writeFile(path.join(repo, 'build', 'out.js'), 'x\n');
		await commitAll('build');
		expect(await gitService.isTracked(repo, 'build')).toBe(true);

		await gitService.untrackPath(repo, 'build');
		expect(await gitService.isTracked(repo, 'build')).toBe(false);
		expect(existsSync(path.join(repo, 'build', 'out.js'))).toBe(true);
		const status = await gitService.getStatus(repo);
		expect(status.staged.map((file) => file.path)).toEqual(['build/out.js']);
	});
});

describe('getDiffWorking', () => {
	test('shows staged and unstaged changes together against HEAD', async () => {
		await writeFile(path.join(repo, 'a.txt'), 'one\n');
		await commitAll('one');
		await writeFile(path.join(repo, 'a.txt'), 'one\ntwo\n');
		await git('add', 'a.txt');
		await writeFile(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');

		const [diff] = await gitService.getDiffWorking(repo, 'a.txt');
		const added = diff.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.type === 'add').map((line) => line.content);
		expect(added).toEqual(['two', 'three']);
	});
});

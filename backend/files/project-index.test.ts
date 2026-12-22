import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execGit } from '../git/git-executor';
import { forgetProjectIndex, getProjectIndex, rankPaths } from './project-index';

let root: string;

async function put(relativePath: string, content = ''): Promise<void> {
	const full = join(root, relativePath);
	await mkdir(dirname(full), { recursive: true });
	await writeFile(full, content);
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'clopen-index-'));
	await execGit(['init', '-q'], root);
	await put('.gitignore', 'out/\n');
	await put('main.py');
	// A sub-repo: `git ls-files` lists it as one entry and never its files.
	await put('sub/app/views.py');
	await execGit(['init', '-q'], join(root, 'sub'));
	await put('out/views.py');
	await put('node_modules/pkg/views.py');
});

afterAll(async () => {
	forgetProjectIndex(root);
	if (root) await rm(root, { recursive: true, force: true });
});

describe('getProjectIndex', () => {
	test('lists files inside sub-repos and git-ignored files, not dependency stores', async () => {
		const index = await getProjectIndex(root);
		expect(index.files).toContain('sub/app/views.py');
		expect(index.files).toContain('out/views.py');
		expect(index.files.some((f) => f.startsWith('node_modules/'))).toBe(false);
		expect(index.files.some((f) => f.endsWith('/'))).toBe(false);
		expect(index.folders).toContain('sub/app');
		expect(index.isIgnored('out/views.py')).toBe(true);
		expect(index.isIgnored('out')).toBe(true);
		expect(index.isIgnored('sub/app/views.py')).toBe(false);
	});
});

describe('rankPaths', () => {
	const rank = (paths: string[], query: string, ignored: string[] = []) =>
		rankPaths(paths, query, (p) => [p.split('/').pop()!, p], (p) => p, (p) => ignored.includes(p), 10);

	test('the best match wins however late it was listed', () => {
		const paths = [...Array.from({ length: 200 }, (_, i) => `a/deep/x${i}/my_views_old.py`), 'views.py'];
		expect(rank(paths, 'views.py')[0]).toBe('views.py');
	});

	test('a git-ignored file ranks below a project file of the same name', () => {
		expect(rank(['out/views.py', 'src/views.py'], 'views.py', ['out/views.py'])).toEqual(['src/views.py', 'out/views.py']);
	});
});

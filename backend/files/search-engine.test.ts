import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execGit } from '../git/git-executor';
import {
	buildPrecheck,
	createNameMatcher,
	buildSearchPattern,
	clipLine,
	replaceInText,
	runCodeSearch,
	runFileNameSearch,
	type CodeFileResult,
	type NameFileResult,
	type SearchRunOptions
} from './search-engine';

let root: string;

async function put(relativePath: string, content: string | Uint8Array): Promise<void> {
	const full = join(root, relativePath);
	await mkdir(dirname(full), { recursive: true });
	await writeFile(full, content);
}

async function searchCode(
	query: string,
	options: Parameters<typeof runCodeSearch>[2] = {},
	run: Partial<SearchRunOptions<CodeFileResult>> = {}
) {
	const results: CodeFileResult[] = [];
	const summary = await runCodeSearch(root, query, options, {
		isIgnored: () => false,
		...run,
		onResults: (batch, progress) => {
			results.push(...batch);
			run.onResults?.(batch, progress);
		}
	});
	return { results, summary, paths: results.map((r) => r.relativePath) };
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'clopen-search-'));

	// A file far past the old 1 MB cap, the match on its last line.
	const filler = 'x = 1  # filler line to make this file large\n'.repeat(30_000);
	await put('app/views.py', `${filler}def getPDFCRM(request):\n    pass\n`);
	await put('app/urls.py', "path('crm', views.getPDFCRM)\n");

	// Deeper than the old 10-level cap.
	await put('a/b/c/d/e/f/g/h/i/j/k/l/deep.ts', 'export const deepNeedle = 1;\n');

	// `target/` is only generated next to Cargo.toml.
	await put('plain/target/kept.txt', 'needleInTarget\n');
	await put('rusty/Cargo.toml', '[package]\n');
	await put('rusty/target/skipped.txt', 'needleInTarget\n');

	// Dependency store: skipped wherever it is.
	await put('node_modules/pkg/index.js', 'needleInTarget\n');

	// Binary content, whatever the extension.
	await put('data/blob.txt', new Uint8Array([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]));

	// A script named like a build directory is still a file to search.
	await put('scripts/build', 'echo needleInScript\n');
});

afterAll(async () => {
	if (root) await rm(root, { recursive: true, force: true });
});

describe('runCodeSearch — reach', () => {
	test('finds a match at the end of a file larger than 1 MB', async () => {
		const { results } = await searchCode('getPDFCRM');
		const views = results.find((r) => r.relativePath === 'app/views.py');
		expect(views).toBeDefined();
		expect(views!.matches[0].line).toBe(30_001);
		expect(results.map((r) => r.relativePath)).toContain('app/urls.py');
	});

	test('finds files deeper than ten folders', async () => {
		const { paths } = await searchCode('deepNeedle');
		expect(paths).toEqual(['a/b/c/d/e/f/g/h/i/j/k/l/deep.ts']);
	});

	test('skips generated folders by context, not by name alone', async () => {
		const { paths } = await searchCode('needleInTarget');
		expect(paths).toContain('plain/target/kept.txt');
		expect(paths).not.toContain('rusty/target/skipped.txt');
		expect(paths.some((p) => p.startsWith('node_modules/'))).toBe(false);
	});

	test('skips binary content and keeps extensionless scripts', async () => {
		expect((await searchCode('needle')).paths).not.toContain('data/blob.txt');
		expect((await searchCode('needleInScript')).paths).toEqual(['scripts/build']);
	});

	test('streams a file bigger than the whole-read limit line by line', async () => {
		const line = 'y'.repeat(1023) + '\n';
		await put('big/huge.log', line.repeat(17 * 1024) + 'tailNeedle here\n');
		try {
			const { results } = await searchCode('tailNeedle');
			expect(results).toHaveLength(1);
			expect(results[0].matches[0].line).toBe(17 * 1024 + 1);
		} finally {
			await rm(join(root, 'big'), { recursive: true, force: true });
		}
	});
});

describe('runCodeSearch — reporting', () => {
	test('reports results in walk order even though files are read in parallel', async () => {
		for (let i = 0; i < 40; i++) {
			await put(`ordered/f${String(i).padStart(2, '0')}.txt`, 'orderNeedle\n');
		}
		try {
			const { paths } = await searchCode('orderNeedle');
			expect(paths).toEqual([...paths].sort());
			expect(paths).toHaveLength(40);
		} finally {
			await rm(join(root, 'ordered'), { recursive: true, force: true });
		}
	});

	test('stops at the result limit and says so', async () => {
		await put('many/m.txt', 'limitNeedle\n'.repeat(50));
		try {
			const { results, summary } = await searchCode('limitNeedle', {}, { maxResults: 10 });
			expect(summary.reason).toBe('limit');
			expect(summary.totalMatches).toBe(10);
			expect(results[0].matches).toHaveLength(10);
			expect(results[0].totalMatches).toBe(50);
		} finally {
			await rm(join(root, 'many'), { recursive: true, force: true });
		}
	});

	test('a cancelled search ends as cancelled', async () => {
		const controller = new AbortController();
		controller.abort();
		const { summary } = await searchCode('getPDFCRM', {}, { signal: controller.signal });
		expect(summary.reason).toBe('cancelled');
	});

	test('rejects an unsafe regex instead of running it', async () => {
		await expect(searchCode('(a+)+', { useRegex: true })).rejects.toThrow();
	});
});

describe('regex semantics', () => {
	test('a lookahead that sees past the line end is not lost to the precheck', async () => {
		await put('look/a.txt', 'endfoo\nother\n');
		try {
			const { paths } = await searchCode('foo(?!\\s)', { useRegex: true });
			expect(paths).toContain('look/a.txt');
		} finally {
			await rm(join(root, 'look'), { recursive: true, force: true });
		}
	});

	test('the precheck is skipped for lookarounds and line-anchored otherwise', () => {
		expect(buildPrecheck(buildSearchPattern('a(?=b)', { useRegex: true })!, true)).toBeUndefined();
		expect(buildPrecheck(buildSearchPattern('^def', { useRegex: true })!, true)!.flags).toContain('m');
	});
});

describe('clipLine', () => {
	test('keeps short lines whole', () => {
		expect(clipLine('const a = 1;', 6, 1)).toEqual({ text: 'const a = 1;', previewColumn: 7, length: 1 });
	});

	test('clips a long line around the match and reports where the match sits in it', () => {
		const line = 'a'.repeat(5000) + 'NEEDLE' + 'b'.repeat(5000);
		const clipped = clipLine(line, 5000, 6);
		expect(clipped.text.length).toBeLessThan(400);
		expect(clipped.text.slice(clipped.previewColumn - 1, clipped.previewColumn - 1 + clipped.length)).toBe('NEEDLE');
	});
});

describe('replaceInText', () => {
	test('replaces with the same line-scoped meaning the search used', () => {
		const pattern = buildSearchPattern('^foo', { useRegex: true })!;
		const out = replaceInText('foo 1\nfoo 2\nbar foo\n', pattern, 'baz');
		expect(out).toEqual({ text: 'baz 1\nbaz 2\nbar foo\n', replacements: 2 });
	});

	test('returns null when nothing matched', () => {
		expect(replaceInText('abc', buildSearchPattern('zzz')!, 'y')).toBeNull();
	});
});

describe('runFileNameSearch', () => {
	test('finds names at any depth, no 100-result cap', async () => {
		for (let i = 0; i < 120; i++) await put(`names/n${i}.spec.ts`, '');
		try {
			const results: NameFileResult[] = [];
			const summary = await runFileNameSearch(root, '.spec.ts', {
				isIgnored: () => false,
				onResults: (batch) => results.push(...batch)
			});
			expect(summary.reason).toBe('done');
			expect(results).toHaveLength(120);
		} finally {
			await rm(join(root, 'names'), { recursive: true, force: true });
		}
	});

	test('finds a deep file by name', async () => {
		const results: NameFileResult[] = [];
		await runFileNameSearch(root, 'deep.ts', { isIgnored: () => false, onResults: (b) => results.push(...b) });
		expect(results.map((r) => r.relativePath)).toEqual(['a/b/c/d/e/f/g/h/i/j/k/l/deep.ts']);
	});
});

describe('name matching', () => {
	test('matches every word in the name, in any order', () => {
		const match = createNameMatcher('controller user');
		expect(match('UserController.php', 'app/Http/UserController.php')).toBe('name');
	});

	test('falls back to the path when the query has several words or a slash', () => {
		expect(createNameMatcher('app/views')('views.py', 'app/views.py')).toBe('path');
		expect(createNameMatcher('emr views')('views.py', 'emrdokter/views.py')).toBe('path');
	});

	test('a single word never matches by path alone', () => {
		expect(createNameMatcher('app')('views.py', 'app/views.py')).toBeNull();
	});

	test('folders are results too', async () => {
		await put('modules/controllers/a.ts', '');
		try {
			const results: NameFileResult[] = [];
			await runFileNameSearch(root, 'controllers', { isIgnored: () => false, onResults: (b) => results.push(...b) });
			expect(results.map((r) => [r.relativePath, r.type, r.match])).toEqual([['modules/controllers', 'directory', 'name']]);
		} finally {
			await rm(join(root, 'modules'), { recursive: true, force: true });
		}
	});
});

describe('git-ignored results', () => {
	test('are still found, and flagged as ignored', async () => {
		const repo = await mkdtemp(join(tmpdir(), 'clopen-search-git-'));
		try {
			await execGit(['init', '-q'], repo);
			await writeFile(join(repo, '.gitignore'), 'generated-out/\n');
			await mkdir(join(repo, 'generated-out'), { recursive: true });
			await writeFile(join(repo, 'generated-out', 'report.json'), '"ignoredNeedle"\n');
			await writeFile(join(repo, 'main.py'), 'ignoredNeedle = 1\n');

			const results: CodeFileResult[] = [];
			await runCodeSearch(repo, 'ignoredNeedle', {}, { onResults: (b) => results.push(...b) });
			const byPath = Object.fromEntries(results.map((r) => [r.relativePath, r.ignored]));
			expect(byPath).toEqual({ 'generated-out/report.json': true, 'main.py': false });
		} finally {
			await rm(repo, { recursive: true, force: true });
		}
	});
});

import { describe, expect, test } from 'bun:test';
import { splitPatchFiles } from './patch-files';

describe('splitPatchFiles', () => {
	test('splits a git diff by file', () => {
		const patch = [
			'diff --git a/a.txt b/a.txt', 'index 1..2 100644', '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-x', '+y',
			'diff --git a/src/b.ts b/src/b.ts', '--- a/src/b.ts', '+++ b/src/b.ts', '@@ -1,2 +1,2 @@', '-a', '+b', ' c'
		].join('\n');
		expect(splitPatchFiles(patch).map((file) => file.path)).toEqual(['a.txt', 'src/b.ts']);
	});

	test('splits a plain unified diff by its headers', () => {
		const patch = ['--- old/x.py', '+++ new/x.py', '@@ -1 +1 @@', '-1', '+2', '--- old/y.py', '+++ new/y.py', '@@ -3 +3 @@', '-3', '+4'].join('\n');
		expect(splitPatchFiles(patch).map((file) => file.path)).toEqual(['new/x.py', 'new/y.py']);
	});

	test('names a deleted file by its old path', () => {
		const patch = ['--- a/gone.md', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye'].join('\n');
		expect(splitPatchFiles(patch)[0].path).toBe('gone.md');
	});

	test('keeps a bare hunk and drops text with none', () => {
		expect(splitPatchFiles('@@ -1 +1 @@\n-a\n+b')).toHaveLength(1);
		expect(splitPatchFiles('just some notes')).toHaveLength(0);
	});
});

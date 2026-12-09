import { describe, expect, test } from 'bun:test';
import { gitignoreEntry, parseCheckIgnore, withIgnoredPath, withIgnoreEntry, withoutIgnoreRule } from './gitignore';

describe('gitignoreEntry', () => {
	test('anchors the path to the repository root', () => {
		expect(gitignoreEntry('src/notes.md')).toBe('/src/notes.md');
	});

	test('normalises Windows separators and a leading slash', () => {
		expect(gitignoreEntry('src\\notes.md')).toBe('/src/notes.md');
		expect(gitignoreEntry('/src/notes.md')).toBe('/src/notes.md');
	});

	test('escapes pattern characters so only that file matches', () => {
		expect(gitignoreEntry('docs/[draft]*.md')).toBe('/docs/\\[draft\\]\\*.md');
		expect(gitignoreEntry('what?.txt')).toBe('/what\\?.txt');
	});

	test('keeps trailing spaces, which git would otherwise strip', () => {
		expect(gitignoreEntry('odd name  ')).toBe('/odd name\\ \\ ');
	});

	test('leading # and ! cannot act as comment or negation once anchored', () => {
		expect(gitignoreEntry('#notes')).toBe('/#notes');
		expect(gitignoreEntry('!important')).toBe('/!important');
	});
});

describe('withIgnoredPath', () => {
	test('creates the file content when there is none', () => {
		expect(withIgnoredPath('', 'build.log')).toBe('/build.log\n');
	});

	test('appends on a new line when the file lacks a trailing newline', () => {
		expect(withIgnoredPath('node_modules', 'build.log')).toBe('node_modules\n/build.log\n');
		expect(withIgnoredPath('node_modules\n', 'build.log')).toBe('node_modules\n/build.log\n');
	});

	test('returns null when the same entry is already there', () => {
		expect(withIgnoredPath('node_modules\r\n/build.log\r\n', 'build.log')).toBeNull();
	});
});

describe('withIgnoreEntry', () => {
	test('appends any line, and skips one already present', () => {
		expect(withIgnoreEntry('dist/\n', '*.log')).toBe('dist/\n*.log\n');
		expect(withIgnoreEntry('dist/\n*.log\n', '*.log')).toBeNull();
	});
});

describe('withoutIgnoreRule', () => {
	test('removes the reported line and keeps the rest byte for byte', () => {
		expect(withoutIgnoreRule('dist/\r\n*.log\r\nnode_modules\r\n', 2, '*.log')).toBe('dist/\r\nnode_modules\r\n');
		expect(withoutIgnoreRule('a\n  b  \nc', 2, 'b')).toBe('a\nc');
	});

	test('refuses when the line no longer holds the rule', () => {
		expect(withoutIgnoreRule('dist/\n*.tmp\n', 2, '*.log')).toBeNull();
		expect(withoutIgnoreRule('dist/\n', 5, 'dist/')).toBeNull();
	});
});

describe('parseCheckIgnore', () => {
	test('reads the four NUL-separated fields per path', () => {
		expect(parseCheckIgnore('.gitignore\u00001\u0000node_modules\u0000node_modules/x\u0000sub/.gitignore\u000016\u0000/dist\u0000sub/dist\u0000')).toEqual([
			{ source: '.gitignore', line: 1, pattern: 'node_modules', path: 'node_modules/x' },
			{ source: 'sub/.gitignore', line: 16, pattern: '/dist', path: 'sub/dist' }
		]);
	});

	test('drops a negation — it decided the path is not ignored', () => {
		expect(parseCheckIgnore('.gitignore\u00003\u0000!keep.log\u0000keep.log\u0000')).toEqual([]);
	});
});

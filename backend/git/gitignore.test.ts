import { describe, expect, test } from 'bun:test';
import { gitignoreEntry, withIgnoredPath } from './gitignore';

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

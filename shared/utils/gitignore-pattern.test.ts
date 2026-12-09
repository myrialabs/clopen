import { describe, expect, test } from 'bun:test';
import { baseNameOf, extensionOf, ignoreEntryFor } from './gitignore-pattern';

describe('ignoreEntryFor — path', () => {
	test('anchors a file to the repository root', () => {
		expect(ignoreEntryFor('src/notes.md', 'path', false)).toBe('/src/notes.md');
	});

	test('marks a folder with a trailing slash, so only a folder matches', () => {
		expect(ignoreEntryFor('dist', 'path', true)).toBe('/dist/');
		expect(ignoreEntryFor('dist/', 'path', true)).toBe('/dist/');
	});
});

describe('ignoreEntryFor — name', () => {
	test('matches the name at any depth', () => {
		expect(ignoreEntryFor('packages/app/node_modules', 'name', true)).toBe('node_modules/');
		expect(ignoreEntryFor('logs/debug.log', 'name', false)).toBe('debug.log');
	});

	test('escapes glob characters and a leading comment or negation', () => {
		expect(ignoreEntryFor('a/[draft].md', 'name', false)).toBe('\\[draft\\].md');
		expect(ignoreEntryFor('a/#notes', 'name', false)).toBe('\\#notes');
		expect(ignoreEntryFor('a/!keep', 'name', false)).toBe('\\!keep');
	});
});

describe('ignoreEntryFor — extension', () => {
	test('ignores every file with the extension', () => {
		expect(ignoreEntryFor('logs/debug.log', 'extension', false)).toBe('*.log');
		expect(ignoreEntryFor('.env.local', 'extension', false)).toBe('*.local');
	});

	test('does not apply to folders or to names without an extension', () => {
		expect(ignoreEntryFor('build.out', 'extension', true)).toBeNull();
		expect(ignoreEntryFor('.env', 'extension', false)).toBeNull();
		expect(ignoreEntryFor('Makefile', 'extension', false)).toBeNull();
	});
});

describe('extensionOf / baseNameOf', () => {
	test('reads the last segment and its extension', () => {
		expect(baseNameOf('a/b/c.tar.gz')).toBe('c.tar.gz');
		expect(baseNameOf('a/b/')).toBe('b');
		expect(extensionOf('c.tar.gz')).toBe('gz');
		expect(extensionOf('trailing.')).toBeNull();
	});
});

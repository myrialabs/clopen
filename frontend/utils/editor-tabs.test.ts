import { describe, expect, test } from 'bun:test';
import {
	fileNameProblem,
	fromStoredTabPath,
	isUntitledPath,
	nextUntitledPath,
	toStoredTabPath,
	untitledName
} from './editor-tabs';

describe('untitled tabs', () => {
	test('take the first free number', () => {
		expect(nextUntitledPath([])).toBe('untitled:Untitled-1');
		expect(nextUntitledPath(['untitled:Untitled-1', 'untitled:Untitled-3', '/work/app/a.ts'])).toBe('untitled:Untitled-2');
	});

	test('are told apart from real files', () => {
		expect(isUntitledPath('untitled:Untitled-1')).toBe(true);
		expect(isUntitledPath('/work/app/untitled:Untitled-1')).toBe(false);
		expect(isUntitledPath(null)).toBe(false);
		expect(untitledName('untitled:Untitled-4')).toBe('Untitled-4');
	});
});

describe('stored tab paths', () => {
	const roundTrip = (path: string, base: string) => fromStoredTabPath(toStoredTabPath(path, base), base);

	test('are relative inside the project', () => {
		expect(toStoredTabPath('/work/app/src/a.ts', '/work/app')).toBe('src/a.ts');
		expect(roundTrip('/work/app/src/a.ts', '/work/app')).toBe('/work/app/src/a.ts');
		expect(roundTrip('C:\\work\\app\\src\\a.ts', 'C:\\work\\app')).toBe('C:\\work\\app\\src\\a.ts');
	});

	test('survive a restore when untitled or outside the project', () => {
		expect(roundTrip('untitled:Untitled-1', '/work/app')).toBe('untitled:Untitled-1');
		expect(roundTrip('/etc/hosts', '/work/app')).toBe('/etc/hosts');
		expect(roundTrip('/work/app-2/a.ts', '/work/app')).toBe('/work/app-2/a.ts');
		expect(roundTrip('D:\\notes\\a.md', 'C:\\work\\app')).toBe('D:\\notes\\a.md');
	});
});

test('file names', () => {
	expect(fileNameProblem('notes.md')).toBeNull();
	expect(fileNameProblem('  ')).not.toBeNull();
	expect(fileNameProblem('src/a.ts')).not.toBeNull();
	expect(fileNameProblem('..')).not.toBeNull();
});

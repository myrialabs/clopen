import { describe, expect, test } from 'bun:test';
import { bulkLabel, matchItems, setPicked, setPickedAllWhenEmpty } from './pick-list';

describe('matchItems', () => {
	test('ignores case and surrounding spaces, and a blank query matches everything', () => {
		const items = ['Go-Perf', 'go-pro', 'pdf'];
		expect(matchItems(items, ' GO ', (item) => item)).toEqual(['Go-Perf', 'go-pro']);
		expect(matchItems(items, '  ', (item) => item)).toEqual(items);
	});
});

describe('setPicked', () => {
	test('completes a partial selection without duplicates', () => {
		expect(setPicked(['b'], ['a', 'b', 'c'], true)).toEqual(['b', 'a', 'c']);
	});

	test('keeps picks that the search is hiding', () => {
		expect(setPicked(['hidden'], ['a', 'b'], true)).toEqual(['hidden', 'a', 'b']);
		expect(setPicked(['hidden', 'a', 'b'], ['a', 'b'], false)).toEqual(['hidden']);
	});
});

describe('setPickedAllWhenEmpty', () => {
	const all = ['a', 'b', 'c'];

	test('unpicking one from "all" leaves the others on', () => {
		expect(setPickedAllWhenEmpty([], ['a'], false, all)).toEqual(['b', 'c']);
	});

	test('a full list is stored as empty', () => {
		expect(setPickedAllWhenEmpty(['a', 'b'], ['c'], true, all)).toEqual([]);
		expect(setPickedAllWhenEmpty(['a'], all, true, all)).toEqual([]);
	});

	test('the last pick stays', () => {
		expect(setPickedAllWhenEmpty(['a'], ['a'], false, all)).toEqual(['a']);
	});
});

describe('bulkLabel', () => {
	test('names the action, and the reach while searching', () => {
		expect(bulkLabel(false, null)).toBe('Select all');
		expect(bulkLabel(true, null)).toBe('Clear');
		expect(bulkLabel(false, 4)).toBe('Select 4 found');
		expect(bulkLabel(true, 4)).toBe('Clear 4 found');
	});
});

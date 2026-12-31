/**
 * What an undo does to each file: the AI's changes go back while the file is
 * as the AI left it, and stay — named, with the reason — once it is not.
 */

import { describe, it, expect } from 'bun:test';
import { fileMoves, isChosen, planRestore, previewOf, type RestorePlanInput } from './restore-plan';

const move = (oldHash: string, newHash: string, unsure = false) => ({ oldHash, newHash, ...(unsure && { unsure: true as const }) });

function plan(moves: RestorePlanInput['moves'], current: Record<string, string>, extra: Partial<RestorePlanInput> = {}) {
	return planRestore({ moves, current: new Map(Object.entries(current)), committed: new Set(), unavailable: new Set(), ...extra })
		.map((item) => [item.path, item.effect, item.state, item.checked, item.targetHash]);
}

describe('undoing the AI\'s changes', () => {
	it('takes back an edit, a new file and a deletion', () => {
		const moves = fileMoves([{ 'a.ts': move('old', 'ai'), 'new.ts': move('', 'n'), 'gone.ts': move('g', '') }], []);
		expect(plan(moves, { 'a.ts': 'ai', 'new.ts': 'n', 'gone.ts': '' })).toEqual([
			['a.ts', 'edit', 'ready', true, 'old'],
			['gone.ts', 'bring-back', 'ready', true, 'g'],
			['new.ts', 'remove', 'ready', true, '']
		]);
	});

	it('goes back over several turns to before the first', () => {
		const moves = fileMoves([{ 'a.ts': move('v0', 'v1') }, { 'a.ts': move('v1', 'v2') }], []);
		expect(plan(moves, { 'a.ts': 'v2' })).toEqual([['a.ts', 'edit', 'ready', true, 'v0']]);
	});

	it('leaves a file alone that changed since, or between the turns', () => {
		expect(plan(fileMoves([{ 'a.ts': move('v0', 'v1') }], []), { 'a.ts': 'mine' })[0]).toEqual(['a.ts', 'edit', 'changed', false, 'v0']);
		const between = fileMoves([{ 'a.ts': move('v0', 'v1') }, { 'a.ts': move('mine', 'v2') }], []);
		expect(plan(between, { 'a.ts': 'v2' })[0][2]).toBe('changed');
	});

	it('leaves committed, doubtful and unavailable files alone', () => {
		const moves = fileMoves([{ 'c.ts': move('o', 'n'), 'd.ts': move('', 'n', true), 'u.ts': move('o', 'n') }], []);
		expect(plan(moves, { 'c.ts': 'n', 'd.ts': 'n', 'u.ts': 'n' }, { committed: new Set(['c.ts']), unavailable: new Set(['u.ts']) }).map((row) => [row[0], row[2], row[3]])).toEqual([
			['c.ts', 'committed', false],
			['d.ts', 'unsure', false],
			['u.ts', 'unavailable', false]
		]);
	});

	it('skips a file that already is as it was', () => {
		expect(plan(fileMoves([{ 'a.ts': move('old', 'ai') }], []), { 'a.ts': 'old' })).toEqual([]);
	});
});

describe('moving through the chat', () => {
	it('goes forward again, over a version git has', () => {
		const moves = fileMoves([], [{ 'a.ts': move('v0', 'v1') }, { 'a.ts': move('v1', 'v2') }]);
		expect(plan(moves, { 'a.ts': 'v0' }, { committed: new Set(['a.ts']) })).toEqual([['a.ts', 'edit', 'ready', true, 'v2']]);
	});

	it('changes over to another branch of the chat', () => {
		const moves = fileMoves([{ 'b.ts': move('', 'b'), 'a.ts': move('v0', 'v1') }], [{ 'c.ts': move('', 'c'), 'a.ts': move('v0', 'v9') }]);
		expect(plan(moves, { 'a.ts': 'v1', 'b.ts': 'b', 'c.ts': '' })).toEqual([
			['a.ts', 'edit', 'ready', true, 'v9'],
			['b.ts', 'remove', 'ready', true, ''],
			['c.ts', 'bring-back', 'ready', true, 'c']
		]);
	});
});

describe('choices', () => {
	const moves = fileMoves([{ 'a.ts': move('o', 'n'), 'c.ts': move('o', 'n'), 'u.ts': move('o', 'n') }], []);
	const items = planRestore({ moves, current: new Map([['a.ts', 'n'], ['c.ts', 'n'], ['u.ts', 'n']]), committed: new Set(['c.ts']), unavailable: new Set(['u.ts']) });
	const picked = (choice?: Parameters<typeof isChosen>[1]) =>
		items.filter((item) => isChosen(item, choice, choice?.paths ? new Set(choice.paths) : null)).map((item) => item.path);

	it('takes the defaults, the ticked paths, or whole groups', () => {
		expect(picked()).toEqual(['a.ts']);
		expect(picked({ paths: ['c.ts'] })).toEqual(['c.ts']);
		expect(picked({ groups: { committed: true } })).toEqual(['a.ts', 'c.ts']);
	});

	it('never takes a file that cannot be put back', () => {
		expect(picked({ paths: ['u.ts'] })).toEqual([]);
	});

	it('counts each state for the dialog', () => {
		expect(previewOf(items).counts).toEqual({ ready: 1, committed: 1, changed: 0, unsure: 0, unavailable: 1 });
	});
});

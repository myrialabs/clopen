import { describe, it, expect } from 'bun:test';

import { createShuffleBag } from './shuffle-bag';

describe('createShuffleBag', () => {
	it('shows every entry once before any comes back', () => {
		const items = ['a', 'b', 'c', 'd', 'e'];
		const draw = createShuffleBag(items);
		for (let round = 0; round < 20; round++) {
			const seen = Array.from({ length: items.length }, draw);
			expect([...seen].sort()).toEqual(items);
		}
	});

	it('never draws the same entry twice in a row, across rounds too', () => {
		const draw = createShuffleBag(['a', 'b', 'c']);
		let previous = draw();
		for (let i = 0; i < 300; i++) {
			const next = draw();
			expect(next).not.toBe(previous);
			previous = next;
		}
	});

	it('swaps a round that would open on the entry the last one closed on', () => {
		// random() = 0 always shuffles to the same order, so round two would
		// otherwise start where round one ended.
		const draw = createShuffleBag(['a', 'b', 'c'], () => 0);
		const first = [draw(), draw(), draw()];
		expect(draw()).not.toBe(first[2]);
	});

	it('keeps returning the only entry of a one-item list', () => {
		const draw = createShuffleBag(['only']);
		expect([draw(), draw(), draw()]).toEqual(['only', 'only', 'only']);
	});
});

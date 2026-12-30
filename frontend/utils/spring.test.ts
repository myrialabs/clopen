import { describe, expect, it } from 'bun:test';
import { springMotion } from './spring';

describe('springMotion', () => {
	it('starts and ends exactly where asked', () => {
		const { positions, duration } = springMotion(300, 0);
		expect(positions[0]).toBe(300);
		expect(positions[positions.length - 1]).toBe(0);
		expect(duration).toBeGreaterThan(200);
		expect(duration).toBeLessThanOrEqual(720);
	});

	it('comes to rest without swinging past when let go at rest', () => {
		const { positions } = springMotion(300, 0);
		for (let i = 1; i < positions.length; i++) expect(positions[i]).toBeLessThanOrEqual(positions[i - 1]);
	});

	it('goes on at the speed it was let go with', () => {
		const { positions } = springMotion(100, 0, 1);
		expect(positions[1]).toBeGreaterThan(108);
	});

	it('does not shoot past the end, however hard the flick', () => {
		for (const position of springMotion(40, 0, -5).positions) expect(position).toBeGreaterThanOrEqual(0);
		for (const position of springMotion(0, 40, 5).positions) expect(position).toBeLessThanOrEqual(40.001);
	});

	it('has nothing to do where it already is', () => {
		expect(springMotion(0, 0).positions).toEqual([0, 0]);
	});
});

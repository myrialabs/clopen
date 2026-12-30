import { describe, expect, it } from 'bun:test';
import { rubberBand, settleSheet } from './sheet-drag';

const resting = { height: 600, expanded: false, extra: 0 };
const expanded = { height: 800, expanded: true, extra: 200 };

describe('settleSheet', () => {
	it('springs back from a short, slow pull', () => {
		expect(settleSheet({ ...resting, offset: 80, velocity: 0.1 })).toBe('resting');
	});

	it('closes on a long pull or a downward flick', () => {
		expect(settleSheet({ ...resting, offset: 260, velocity: 0 })).toBe('closed');
		expect(settleSheet({ ...resting, offset: 40, velocity: 0.9 })).toBe('closed');
	});

	it('stays when the finger turns back up before letting go', () => {
		expect(settleSheet({ ...resting, offset: 300, velocity: -0.8 })).toBe('resting');
		expect(settleSheet({ ...expanded, offset: 300, velocity: -0.8 })).toBe('expanded');
	});

	it('grows on an upward pull or flick, not on a nudge', () => {
		expect(settleSheet({ ...resting, offset: -90, velocity: -0.1 })).toBe('expanded');
		expect(settleSheet({ ...resting, offset: -12, velocity: -0.7 })).toBe('expanded');
		expect(settleSheet({ ...resting, offset: -12, velocity: 0 })).toBe('resting');
	});

	it('takes an expanded sheet back to rest before closing it', () => {
		expect(settleSheet({ ...expanded, offset: 60, velocity: 0 })).toBe('expanded');
		expect(settleSheet({ ...expanded, offset: 60, velocity: 0.8 })).toBe('resting');
		expect(settleSheet({ ...expanded, offset: 250, velocity: 0 })).toBe('resting');
		expect(settleSheet({ ...expanded, offset: 480, velocity: 0 })).toBe('closed');
	});
});

describe('rubberBand', () => {
	it('gives less the further it is pulled, in both directions', () => {
		expect(rubberBand(0)).toBe(0);
		expect(rubberBand(50)).toBeGreaterThan(0);
		expect(rubberBand(50)).toBeLessThan(50);
		expect(rubberBand(5000)).toBeLessThan(48);
		expect(rubberBand(-50)).toBeCloseTo(-rubberBand(50));
	});
});

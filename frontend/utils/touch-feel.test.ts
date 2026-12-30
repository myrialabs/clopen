import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { sendContextMenuOnHold } from './touch-feel';

type Listener = (event: unknown) => void;

const originals = { window: globalThis.window, MouseEvent: globalThis.MouseEvent };
let listeners: Map<string, Listener>;
let sent: number;
let taken: boolean;
let stop: () => void;

/** What the finger is on; `own` is a place with a hold of its own. */
const target = (own = false) => ({
	isConnected: true,
	closest: () => (own ? {} : null),
	dispatchEvent: () => {
		sent++;
		return !taken;
	}
});

const touch = (type: string, element: unknown, x = 10, y = 10, fingers = 1) => {
	let prevented = false;
	const event = {
		target: element,
		touches: Array.from({ length: fingers }, () => ({ clientX: x, clientY: y })),
		cancelable: true,
		preventDefault: () => (prevented = true)
	};
	listeners.get(type)?.(event);
	return () => prevented;
};

beforeEach(() => {
	listeners = new Map();
	sent = 0;
	taken = true;
	Object.assign(globalThis, {
		window: { getSelection: () => null },
		MouseEvent: class {}
	});
	stop = sendContextMenuOnHold({
		addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
		removeEventListener: () => {}
	} as unknown as Document);
});

afterEach(() => {
	stop();
	Object.assign(globalThis, originals);
});

describe('press and hold', () => {
	it('opens the menu and swallows the click that would follow', async () => {
		const element = target();
		touch('touchstart', element);
		await Bun.sleep(480);
		expect(sent).toBe(1);
		expect(touch('touchend', element)()).toBe(true);
	});

	it('is an ordinary tap when the finger lifts early', async () => {
		const element = target();
		touch('touchstart', element);
		expect(touch('touchend', element)()).toBe(false);
		await Bun.sleep(480);
		expect(sent).toBe(0);
	});

	it('is a scroll when the finger moves, but forgives a tremble', async () => {
		touch('touchstart', target());
		touch('touchmove', null, 10, 40);
		await Bun.sleep(480);
		expect(sent).toBe(0);

		touch('touchstart', target());
		touch('touchmove', null, 13, 14);
		await Bun.sleep(480);
		expect(sent).toBe(1);
	});

	it('leaves the click alone when nothing opened', async () => {
		taken = false;
		const element = target();
		touch('touchstart', element);
		await Bun.sleep(480);
		expect(touch('touchend', element)()).toBe(false);
	});

	it('stays out of fields, editors and pinches', async () => {
		touch('touchstart', target(true));
		await Bun.sleep(480);
		touch('touchstart', target(), 10, 10, 2);
		await Bun.sleep(480);
		expect(sent).toBe(0);
	});
});

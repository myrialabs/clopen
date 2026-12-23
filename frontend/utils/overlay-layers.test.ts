/**
 * Overlay layers.
 *
 * What this replaced: every overlay listened to the window on its own, so one
 * Escape closed a dialog and the modal under it, and a dialog opened from a row
 * menu left the keyboard on the row behind it. So what is tested is who gets a
 * key, where focus sits, and when the page may scroll again.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { isBehindOverlay, openOverlayLayer } from './overlay-layers';

type Listener = (event: unknown) => void;

class FakeTarget {
	listeners = new Map<string, Listener[]>();
	addEventListener(type: string, listener: Listener) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	removeEventListener(type: string, listener: Listener) {
		this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== listener));
	}
	fire(type: string, event: unknown) {
		for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
	}
}

/** Just enough of an element: a parent chain, containment and focus. */
class FakeElement {
	isConnected = true;
	disabled = false;
	style = { overflow: '' };
	aboveOverlays = false;
	children: FakeElement[] = [];
	constructor(public parentNode: FakeElement | null = null) {
		parentNode?.children.push(this);
	}
	contains(other: FakeElement | null): boolean {
		for (let node = other; node; node = node.parentNode) if (node === this) return true;
		return false;
	}
	closest(): FakeElement | null {
		if (this.aboveOverlays) return this;
		return this.parentNode?.closest() ?? null;
	}
	querySelectorAll(): FakeElement[] {
		return this.children.filter((child) => !child.disabled);
	}
	focus() {
		if (this.disabled) return;
		doc.activeElement = this;
		doc.fire('focusin', { target: this });
	}
}

class FakeDocument extends FakeTarget {
	body = new FakeElement();
	app = new FakeElement(this.body);
	activeElement: FakeElement = this.body;
	getElementById() {
		return this.app;
	}
}

let doc: FakeDocument;
let win: FakeTarget & { matchMedia: () => { matches: boolean } };
let frames: Array<() => void>;
let touch: boolean;
let closers: Array<() => void>;

const names = ['document', 'window', 'requestAnimationFrame'] as const;
const originals = new Map<string, unknown>();

beforeEach(() => {
	doc = new FakeDocument();
	touch = false;
	win = Object.assign(new FakeTarget(), { matchMedia: () => ({ matches: touch }) });
	frames = [];
	closers = [];
	const globals = globalThis as unknown as Record<string, unknown>;
	for (const name of names) originals.set(name, globals[name]);
	globals.document = doc;
	globals.window = win;
	globals.requestAnimationFrame = (callback: () => void) => frames.push(callback);
});

afterEach(() => {
	for (const close of closers) close();
	const globals = globalThis as unknown as Record<string, unknown>;
	for (const name of names) globals[name] = originals.get(name);
});

function open(options: { onKeydown?: () => void; initial?: FakeElement; element?: FakeElement } = {}) {
	const element = options.element ?? new FakeElement(doc.body);
	const close = openOverlayLayer(element as unknown as HTMLElement, {
		onKeydown: options.onKeydown,
		initialFocus: () => options.initial as unknown as HTMLElement
	});
	closers.push(close);
	return { element, close };
}

const press = (key: string, shiftKey = false) => win.fire('keydown', { key, shiftKey });
const runFrames = () => frames.splice(0).forEach((frame) => frame());

describe('keys', () => {
	it('reach only the layer on top, and the one below once it is gone', () => {
		const got: string[] = [];
		open({ onKeydown: () => got.push('modal') });
		const dialog = open({ onKeydown: () => got.push('dialog') });
		press('Escape');
		expect(got).toEqual(['dialog']);
		dialog.close();
		press('Escape');
		expect(got).toEqual(['dialog', 'modal']);
	});

	it('do not reach the layer below when the top one closes on that very key', () => {
		const got: string[] = [];
		open({ onKeydown: () => got.push('modal') });
		const dialog = open({
			onKeydown: () => {
				got.push('dialog');
				dialog.close();
			}
		});
		press('Escape');
		expect(got).toEqual(['dialog']);
	});
});

describe('focus', () => {
	it('moves into the layer and returns to the row', () => {
		const row = new FakeElement(doc.app);
		row.focus();
		const element = new FakeElement(doc.body);
		const cancel = new FakeElement(element);
		const { close } = open({ element, initial: cancel });
		expect(doc.activeElement).toBe(cancel);
		close();
		expect(doc.activeElement).toBe(row);
	});

	it('falls back to the layer when the first choice is disabled', () => {
		const element = new FakeElement(doc.body);
		const confirm = new FakeElement(element);
		confirm.disabled = true;
		open({ element, initial: confirm });
		expect(doc.activeElement).toBe(element);
	});

	it('comes back when something behind the layer takes it', () => {
		const row = new FakeElement(doc.app);
		const element = new FakeElement(doc.body);
		const input = new FakeElement(element);
		open({ element, initial: input });
		row.focus();
		runFrames();
		expect(doc.activeElement).toBe(input);
	});

	it('wraps when Tab leaves the layer, in the direction it left', () => {
		const row = new FakeElement(doc.app);
		const element = new FakeElement(doc.body);
		const first = new FakeElement(element);
		const last = new FakeElement(element);
		open({ element, initial: last });
		press('Tab');
		row.focus();
		runFrames();
		expect(doc.activeElement).toBe(first);
		press('Tab', true);
		row.focus();
		runFrames();
		expect(doc.activeElement).toBe(last);
	});

	it('stays on a menu or a notification floating over the layer', () => {
		open();
		const menu = new FakeElement(doc.body);
		menu.focus();
		runFrames();
		expect(doc.activeElement).toBe(menu);
		const toast = new FakeElement(doc.app);
		toast.aboveOverlays = true;
		toast.focus();
		runFrames();
		expect(doc.activeElement).toBe(toast);
	});

	it('stays where a confirmed action put it before the layer closed', () => {
		const row = new FakeElement(doc.app);
		const editor = new FakeElement(doc.app);
		row.focus();
		const { close } = open();
		editor.focus();
		close();
		runFrames();
		expect(doc.activeElement).toBe(editor);
	});

	it('skips a layer that closed underneath, in either order', () => {
		const row = new FakeElement(doc.app);
		row.focus();
		const palette = open();
		const dialog = open();
		palette.close();
		expect(doc.activeElement).toBe(dialog.element);
		dialog.close();
		expect(doc.activeElement).toBe(row);
	});

	it('is not given back to the page on a touchscreen', () => {
		touch = true;
		const field = new FakeElement(doc.app);
		field.focus();
		const { element, close } = open();
		close();
		expect(doc.activeElement).toBe(element);
	});
});

it('keeps the page from scrolling until the last layer closes', () => {
	doc.body.style.overflow = 'auto';
	const modal = open();
	const dialog = open();
	dialog.close();
	expect(doc.body.style.overflow).toBe('hidden');
	modal.close();
	expect(doc.body.style.overflow).toBe('auto');
});

it('knows what is behind the overlay on top', () => {
	const picker = new FakeElement(doc.app);
	const behind = () => isBehindOverlay(picker as unknown as Node);
	expect(behind()).toBe(false);
	const { close } = open();
	expect(behind()).toBe(true);
	close();
	expect(behind()).toBe(false);
});

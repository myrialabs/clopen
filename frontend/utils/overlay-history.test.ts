import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createOverlayHistory } from './overlay-history';

type State = { overlays?: number } | null;

/** A browser history: `go` lands later, as the real one does, and fires popstate. */
class FakeHistory {
	entries: State[] = [null];
	index = 0;
	pops: Array<() => void> = [];
	get state() {
		return this.entries[this.index];
	}
	pushState(state: State) {
		this.entries = [...this.entries.slice(0, this.index + 1), state];
		this.index++;
	}
	go(delta: number) {
		setTimeout(() => {
			this.index += delta;
			this.pops.forEach((pop) => pop());
		}, 5);
	}
}

const originals = { window: globalThis.window, history: globalThis.history };
let fake: FakeHistory;
let layers: string[];
let refuses: boolean;
let overlays: ReturnType<typeof createOverlayHistory>;

const settled = () => Bun.sleep(130);
const pressBack = () => fake.go(-1);

function open(name: string) {
	layers.push(name);
	overlays.changed();
}
function close() {
	layers.pop();
	overlays.changed();
}

beforeEach(() => {
	fake = new FakeHistory();
	layers = [];
	refuses = false;
	Object.assign(globalThis, {
		history: fake,
		window: { addEventListener: (_: string, listener: () => void) => fake.pops.push(listener) }
	});
	overlays = createOverlayHistory({
		depth: () => layers.length,
		dismissTop: () => {
			if (!refuses) close();
		}
	});
});

afterEach(() => {
	Object.assign(globalThis, originals);
});

describe('back button', () => {
	it('closes one layer at a time, then leaves the app alone', async () => {
		open('modal');
		await settled();
		open('dialog');
		await settled();
		expect(fake.index).toBe(2);

		pressBack();
		await settled();
		expect(layers).toEqual(['modal']);
		pressBack();
		await settled();
		expect(layers).toEqual([]);
		expect(fake.index).toBe(0);
	});

	it('takes its entry back when a layer is closed on screen', async () => {
		open('modal');
		await settled();
		close();
		await settled();
		expect(fake.index).toBe(0);
	});

	it('keeps one entry when a menu is replaced by the dialog it opened', async () => {
		open('menu');
		await settled();
		close();
		open('dialog');
		await settled();
		expect(fake.index).toBe(1);
		expect(layers).toEqual(['dialog']);
	});

	it('guards again when the layer refuses to close', async () => {
		open('editor');
		await settled();
		refuses = true;
		pressBack();
		await settled();
		expect(layers).toEqual(['editor']);
		expect(fake.index).toBe(1);
	});

	it('drops entries left over from before a reload', async () => {
		fake.pushState({ overlays: 1 });
		fake.pushState({ overlays: 2 });
		createOverlayHistory({ depth: () => 0, dismissTop: () => {} });
		await settled();
		expect(fake.index).toBe(0);
	});

	it('survives a layer opening while an entry is being taken back', async () => {
		open('a');
		await settled();
		close();
		await Bun.sleep(52);
		open('b');
		await settled();
		expect(layers).toEqual(['b']);
		expect(fake.index).toBe(1);
	});
});

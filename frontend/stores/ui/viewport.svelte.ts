/**
 * What kind of screen this is — the one answer every component uses.
 *
 * Components used to measure the window themselves, against different limits
 * (768 in the modals, 1024 in the workspace), so a tablet got half of each
 * layout. Ask here instead of reading `innerWidth` or `matchMedia`.
 *
 * It also publishes the part of the window that can actually be seen as the
 * `--view-top` and `--view-bottom` variables: iOS slides the keyboard over the
 * page without resizing it, so anything pinned to the bottom would sit behind
 * the keys. Overlays are laid out between those two lines.
 */

/** Below this, overlays are sheets and full screens. Same line as Tailwind's `md`. */
export const PHONE_MAX_WIDTH = 768;
/** Below this, the workspace shows one panel at a time. Same line as Tailwind's `lg`. */
export const COMPACT_MAX_WIDTH = 1024;
/** Shortest side of the largest phones; a small tablet starts well above it. */
const PHONE_MAX_SHORT_SIDE = 500;
/** A smaller loss of height is the browser's own bar, not a keyboard. */
const KEYBOARD_MIN_HEIGHT = 120;

const hasWindow = typeof window !== 'undefined';
const matches = (query: string) => hasWindow && window.matchMedia(query).matches;

let width = $state(hasWindow ? window.innerWidth : 1280);
let height = $state(hasWindow ? window.innerHeight : 800);
let hiddenTop = $state(0);
let hiddenBottom = $state(0);
/** Tallest the window has been at this width: what it is without a keyboard. */
let tallest = $state(hasWindow ? window.innerHeight : 800);
let touch = $state(matches('(hover: none) and (pointer: coarse)'));

function measure() {
	tallest = window.innerWidth === width ? Math.max(tallest, window.innerHeight) : window.innerHeight;
	width = window.innerWidth;
	height = window.innerHeight;
	const view = window.visualViewport;
	// A pinch zoom also shrinks the visual viewport, and nothing is covered then.
	const zoomed = !view || Math.abs(view.scale - 1) > 0.01;
	const covered = zoomed ? 0 : window.innerHeight - view.height;
	const top = covered > 0 ? Math.max(0, view!.offsetTop) : 0;
	hiddenTop = Math.round(top);
	hiddenBottom = Math.max(0, Math.round(covered - top));
	const root = document.documentElement.style;
	root.setProperty('--view-top', `${hiddenTop}px`);
	root.setProperty('--view-bottom', `${hiddenBottom}px`);
}

if (hasWindow) {
	measure();
	window.addEventListener('resize', measure);
	window.visualViewport?.addEventListener('resize', measure);
	window.visualViewport?.addEventListener('scroll', measure);
	window
		.matchMedia('(hover: none) and (pointer: coarse)')
		.addEventListener('change', (event) => (touch = event.matches));
}

export const viewport = {
	get width() {
		return width;
	},
	/** Height that can be seen, without what a keyboard covers. */
	get visibleHeight() {
		return height - hiddenTop - hiddenBottom;
	},
	/** The primary input is a finger. */
	get isTouch() {
		return touch;
	},
	/**
	 * A phone, or a window as narrow as one. A phone turned sideways is wider
	 * than the limit and still a phone; it is told by its screen, which a
	 * keyboard does not change.
	 */
	get isPhone() {
		return width < PHONE_MAX_WIDTH || (touch && Math.min(window.screen.width, window.screen.height) < PHONE_MAX_SHORT_SIDE);
	},
	/** Phones and tablets: one panel at a time. */
	get isCompact() {
		return width < COMPACT_MAX_WIDTH;
	},
	/** An on-screen keyboard is up: iOS covers part of the page with it, Android shrinks the page. */
	get keyboardOpen() {
		return hiddenTop + hiddenBottom > KEYBOARD_MIN_HEIGHT || (touch && tallest - height > KEYBOARD_MIN_HEIGHT);
	}
};

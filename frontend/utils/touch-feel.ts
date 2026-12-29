/**
 * What a touchscreen expects that a browser leaves out.
 *
 * Every row menu in Clopen opens on `contextmenu`. Android sends that event for
 * a press and hold; Safari on iPhone and iPad never does, so the menus could
 * not be opened there by the gesture people try first. This sends it for them,
 * once, for the whole app — a component only ever listens to `contextmenu`.
 */

/** A little before iOS starts selecting text, so the menu wins. */
const HOLD_MS = 450;
/** A finger is never perfectly still. */
const TOLERANCE = 10;

/** Places where holding already means something: selecting, drawing, a program of its own. */
const OWN_HOLD = 'input, textarea, select, a[href], canvas, video, [contenteditable="true"], .monaco-editor, .xterm, [data-sheet-handle]';

const isAppleTouch = () =>
	/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** Send `contextmenu` for a press and hold. Returns the function that stops it. */
export function sendContextMenuOnHold(root: Document = document): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let start = { x: 0, y: 0 };
	/** The hold opened something, so lifting the finger must not also click. */
	let opened = false;

	const cancel = () => clearTimeout(timer);

	const onTouchStart = (event: TouchEvent) => {
		cancel();
		opened = false;
		const target = event.target as Element | null;
		if (event.touches.length !== 1 || !target || target.closest(OWN_HOLD)) return;
		start = { x: event.touches[0].clientX, y: event.touches[0].clientY };
		timer = setTimeout(() => {
			if (!target.isConnected) return;
			const menu = new MouseEvent('contextmenu', {
				bubbles: true,
				cancelable: true,
				composed: true,
				button: 2,
				clientX: start.x,
				clientY: start.y
			});
			// Nobody took it: this stays an ordinary hold, and text can be selected.
			if (target.dispatchEvent(menu)) return;
			opened = true;
			window.getSelection()?.removeAllRanges();
		}, HOLD_MS);
	};
	const onTouchMove = (event: TouchEvent) => {
		const { clientX, clientY } = event.touches[0];
		if (Math.hypot(clientX - start.x, clientY - start.y) > TOLERANCE) cancel();
	};
	const onTouchEnd = (event: TouchEvent) => {
		cancel();
		if (!opened) return;
		opened = false;
		if (event.cancelable) event.preventDefault();
	};

	root.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
	root.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
	root.addEventListener('touchend', onTouchEnd, { capture: true, passive: false });
	root.addEventListener('touchcancel', cancel, true);
	return () => {
		cancel();
		root.removeEventListener('touchstart', onTouchStart, true);
		root.removeEventListener('touchmove', onTouchMove, true);
		root.removeEventListener('touchend', onTouchEnd, true);
		root.removeEventListener('touchcancel', cancel, true);
	};
}

/** Call once, when the app starts. */
export function installTouchFeel(): void {
	// The listeners also switch on `:active` in Safari, which ignores it on a
	// page that listens to no touch; app.css gives buttons their pressed look.
	if (isAppleTouch()) sendContextMenuOnHold();
}

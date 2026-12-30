/**
 * The back button closes what is on top.
 *
 * On a phone, "back" is how people leave a screen. Clopen has no pages, so with
 * a modal open it left Clopen altogether. Every open overlay layer therefore
 * holds one history entry, and going back dismisses the top one.
 *
 * One entry per layer, never a single entry pushed again after each press:
 * Chrome skips entries that were added without the user touching the page, so
 * the second press would leave after all.
 */

interface OverlayHistoryHost {
	/** How many layers are open now. */
	depth: () => number;
	/** Close the top layer, as Escape would. It may refuse (unsaved changes). */
	dismissTop: () => void;
}

/** A menu that opens a dialog closes and opens in one go; only the outcome counts. */
const SETTLE_MS = 50;

export function createOverlayHistory(host: OverlayHistoryHost) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** Our own `history.go` is under way; its popstate is not the user's. */
	let rewinding = false;
	let listening = false;

	const entries = (): number => (history.state as { overlays?: number } | null)?.overlays ?? 0;

	function settle() {
		timer = undefined;
		if (rewinding || typeof history === 'undefined') return;
		const wanted = host.depth();
		const current = entries();
		if (wanted < current) {
			rewinding = true;
			history.go(wanted - current);
			return;
		}
		for (let depth = current + 1; depth <= wanted; depth++) history.pushState({ overlays: depth }, '');
	}

	function schedule() {
		clearTimeout(timer);
		timer = setTimeout(settle, SETTLE_MS);
	}

	function onPopState() {
		if (rewinding) {
			rewinding = false;
			schedule();
			return;
		}
		if (host.depth() > entries()) host.dismissTop();
		// A layer that stayed open gets its entry back.
		schedule();
	}

	/** Call whenever a layer opened or closed. */
	function changed() {
		if (!listening) {
			listening = true;
			window.addEventListener('popstate', onPopState);
		}
		schedule();
	}

	// Entries outlive a reload and the overlays they stood for do not; left
	// there, the first press of back would do nothing.
	if (typeof history !== 'undefined' && entries() > 0) changed();

	return { changed };
}

/**
 * Overlay Layers
 *
 * Everything that covers the workspace (Modal, Dialog, Alert, Lightbox, the
 * command palette) registers here while it is open, so there is one answer to
 * "which one is on top". Without it each overlay listened to the window on its
 * own: Escape closed a dialog and the modal under it together, and a dialog
 * opened from a row menu left the keyboard on the row behind it, where Space
 * reopened the menu over the dialog.
 *
 * The top layer
 * - receives the keys nothing inside it handled;
 * - holds the focus: it takes it on opening, gets it back when something behind
 *   it grabs it, and returns it to where it came from on closing;
 * - is what the browser's back button closes (see `overlay-history`);
 * - keeps the page from scrolling until the last layer is gone.
 *
 * A layer is released when it starts closing, not when its closing transition
 * ends, so register from an `$effect` on `isOpen`, never from an action.
 */

import { createOverlayHistory } from './overlay-history';
import { logicallyContains } from './portal';

export interface OverlayLayerOptions {
	/** Keys that reached the window while this layer is on top. */
	onKeydown?: (event: KeyboardEvent) => void;
	/** Close this layer: the back button was pressed. Leave out for one that must be answered. */
	onBack?: () => void;
	/** What to focus on opening; defaults to the layer itself. Skipped when its content already took focus. */
	initialFocus?: () => HTMLElement | null | undefined;
}

interface OverlayLayer extends OverlayLayerOptions {
	element: HTMLElement;
	/** Where focus goes once this layer closes. */
	returnTo: HTMLElement | null;
	/** Where focus last was inside this layer. */
	lastFocused: HTMLElement | null;
}

const FOCUSABLE =
	'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const layers: OverlayLayer[] = [];
let pageOverflow = '';
/** Direction of a Tab press whose focus move has not been settled yet. */
let tabDirection: 'forward' | 'backward' | null = null;

const overlayHistory = createOverlayHistory({
	depth: () => layers.length,
	dismissTop: () => topLayer()?.onBack?.()
});

const topLayer = (): OverlayLayer | null => layers[layers.length - 1] ?? null;

/** On a touchscreen, giving focus back to a field would raise the keyboard. */
const isTouch = () => window.matchMedia('(hover: none) and (pointer: coarse)').matches;

const focusOn = (element: HTMLElement | null | undefined) => element?.focus({ preventScroll: true });

function currentFocus(): HTMLElement | null {
	const active = document.activeElement as HTMLElement | null;
	return active && active !== document.body ? active : null;
}

/** First element inside `container` the keyboard can land on. */
export function firstFocusable(container: HTMLElement | null | undefined): HTMLElement | null {
	return container?.querySelector<HTMLElement>(FOCUSABLE) ?? null;
}

/** Whether `node` sits behind the overlay on top, and so should ignore the keyboard. */
export function isBehindOverlay(node: Node): boolean {
	const top = topLayer();
	return !!top && !logicallyContains(top.element, node);
}

/**
 * Behind the top layer, as opposed to floating over it: menus and pickers are
 * portaled to the body and may be opened from a layer they are not part of.
 */
function isBackground(node: Element): boolean {
	if (!isBehindOverlay(node) || node.closest('[data-above-overlays]')) return false;
	if (document.getElementById('app')?.contains(node)) return true;
	return layers.slice(0, -1).some((layer) => logicallyContains(layer.element, node));
}

function handleKeydown(event: KeyboardEvent) {
	topLayer()?.onKeydown?.(event);
}

function trackTab(event: KeyboardEvent) {
	tabDirection = event.key === 'Tab' ? (event.shiftKey ? 'backward' : 'forward') : null;
}

function handleFocusIn(event: FocusEvent) {
	const top = topLayer();
	const target = event.target as HTMLElement;
	if (!top) return;
	if (logicallyContains(top.element, target)) {
		top.lastFocused = target;
		tabDirection = null;
		return;
	}
	if (!isBackground(target)) return;

	const direction = tabDirection;
	tabDirection = null;
	// A frame later: confirming a dialog may focus an editor on purpose just
	// before the dialog closes, and that focus has to stand.
	requestAnimationFrame(() => {
		const active = currentFocus();
		if (topLayer() !== top || !active || !isBackground(active)) return;
		if (direction) {
			const all = Array.from(top.element.querySelectorAll<HTMLElement>(FOCUSABLE));
			focusOn((direction === 'forward' ? all[0] : all[all.length - 1]) ?? top.element);
			return;
		}
		focusOn(top.lastFocused?.isConnected ? top.lastFocused : top.element);
	});
}

function attach() {
	pageOverflow = document.body.style.overflow;
	document.body.style.overflow = 'hidden';
	window.addEventListener('keydown', trackTab, true);
	window.addEventListener('keydown', handleKeydown);
	document.addEventListener('focusin', handleFocusIn);
}

function detach() {
	document.body.style.overflow = pageOverflow;
	tabDirection = null;
	window.removeEventListener('keydown', trackTab, true);
	window.removeEventListener('keydown', handleKeydown);
	document.removeEventListener('focusin', handleFocusIn);
}

/** Put an overlay on top. Returns the function that takes it away again. */
export function openOverlayLayer(element: HTMLElement, options: OverlayLayerOptions = {}): () => void {
	const focused = currentFocus();
	const alreadyInside = !!focused && logicallyContains(element, focused);
	const layer: OverlayLayer = {
		...options,
		element,
		returnTo: alreadyInside ? null : focused,
		lastFocused: alreadyInside ? focused : null
	};
	if (layers.length === 0) attach();
	layers.push(layer);
	overlayHistory.changed();

	if (!alreadyInside) {
		focusOn(options.initialFocus?.() ?? element);
		// A disabled or hidden choice refuses focus; the layer itself never does.
		if (!logicallyContains(element, document.activeElement)) focusOn(element);
	}

	return () => {
		const index = layers.indexOf(layer);
		if (index === -1) return;
		const wasTop = index === layers.length - 1;
		layers.splice(index, 1);
		overlayHistory.changed();

		// A layer opened from this one would return focus into what just closed.
		for (const above of layers.slice(index)) {
			if (!above.returnTo || logicallyContains(element, above.returnTo)) above.returnTo = layer.returnTo;
		}
		if (layers.length === 0) detach();
		if (!wasTop) return;

		// Focus the user or the confirmed action already moved elsewhere stays there.
		const active = currentFocus();
		if (active && !logicallyContains(element, active)) return;
		const below = topLayer();
		if (layer.returnTo?.isConnected && !(below && isBackground(layer.returnTo))) {
			if (below || !isTouch()) focusOn(layer.returnTo);
		} else if (below) {
			focusOn(below.lastFocused?.isConnected ? below.lastFocused : below.element);
		}
	};
}

/** Escape in a search with text in it empties the search; what the search is in stays open. */
export function clearsSearch(event: KeyboardEvent): boolean {
	return event.target instanceof Element && event.target.matches('[data-escape-clears]');
}

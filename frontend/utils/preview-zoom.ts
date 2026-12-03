/**
 * Pinch-to-zoom inside a preview zooms the preview, never Clopen.
 *
 * A trackpad pinch reaches the page as `wheel` events with `ctrlKey` set
 * (Chrome, Edge, Firefox) or as `gesture*` events (Safari); a touchscreen
 * pinch as two moving touches. The browser's answer to all of them is to
 * zoom the whole page. Some renderers handle the pinch themselves; the rest
 * let it through, so pinching a PDF zoomed the document while pinching a
 * slide deck zoomed the app around it. This catches what a preview leaves
 * unhandled and turns it into the preview's own zoom; where the preview has
 * no zoom, it still keeps the page still.
 */

export interface PinchZoomTarget {
	zoomIn(): void;
	zoomOut(): void;
	/**
	 * Take every pinch, before the renderer sees it — for renderers whose own
	 * pinch jumps several zoom levels at a time.
	 */
	takeOver?: boolean;
}

/** Wheel distance one zoom step takes, so a pinch moves a few steps, not dozens. */
const WHEEL_STEP = 40;
/** Scale change one zoom step takes in a Safari gesture or a two-finger pinch. */
const GESTURE_STEP = 0.12;

interface SafariGestureEvent extends UIEvent {
	scale: number;
}

function spread(touches: TouchList): number {
	const [a, b] = [touches[0], touches[1]];
	return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

export function pinchZoom(node: HTMLElement, initial: PinchZoomTarget | null) {
	let target = initial;
	let wheelTravel = 0;
	let lastGestureScale = 1;
	let touchSpread = 0;

	const step = (zoomIn: boolean) => {
		if (zoomIn) target?.zoomIn();
		else target?.zoomOut();
	};

	const zoomByWheel = (event: WheelEvent) => {
		event.preventDefault();
		if (!target) return;
		wheelTravel += event.deltaY;
		while (Math.abs(wheelTravel) >= WHEEL_STEP) {
			step(wheelTravel < 0);
			wheelTravel -= Math.sign(wheelTravel) * WHEEL_STEP;
		}
	};

	const onWheelCapture = (event: WheelEvent) => {
		if (!event.ctrlKey || !target?.takeOver) return;
		event.stopPropagation();
		zoomByWheel(event);
	};
	const onWheel = (event: WheelEvent) => {
		if (!event.ctrlKey) return;
		// A renderer that zooms on pinch has already acted on this one.
		if (event.defaultPrevented) return;
		zoomByWheel(event);
	};

	const onGestureStart = (event: Event) => {
		event.preventDefault();
		lastGestureScale = 1;
	};
	const onGestureChange = (event: Event) => {
		event.preventDefault();
		if (!target) return;
		const scale = (event as SafariGestureEvent).scale;
		while (Math.abs(scale - lastGestureScale) >= GESTURE_STEP) {
			const zoomIn = scale > lastGestureScale;
			step(zoomIn);
			lastGestureScale += zoomIn ? GESTURE_STEP : -GESTURE_STEP;
		}
	};

	const onTouchStart = (event: TouchEvent) => {
		touchSpread = event.touches.length === 2 ? spread(event.touches) : 0;
	};
	const onTouchMove = (event: TouchEvent) => {
		if (event.touches.length !== 2 || !touchSpread) return;
		if (event.defaultPrevented && !target?.takeOver) return;
		event.preventDefault();
		if (!target) return;
		const ratio = spread(event.touches) / touchSpread;
		if (Math.abs(ratio - 1) < GESTURE_STEP) return;
		step(ratio > 1);
		touchSpread = spread(event.touches);
	};
	const onTouchEnd = (event: TouchEvent) => {
		if (event.touches.length < 2) touchSpread = 0;
	};

	// The browser's own pinch-zoom would move the page; panning stays.
	node.style.touchAction = 'pan-x pan-y';
	node.addEventListener('wheel', onWheelCapture, { capture: true, passive: false });
	node.addEventListener('wheel', onWheel, { passive: false });
	node.addEventListener('gesturestart', onGestureStart);
	node.addEventListener('gesturechange', onGestureChange);
	node.addEventListener('touchstart', onTouchStart, { passive: true });
	node.addEventListener('touchmove', onTouchMove, { passive: false });
	node.addEventListener('touchend', onTouchEnd);
	node.addEventListener('touchcancel', onTouchEnd);

	return {
		update(next: PinchZoomTarget | null) {
			target = next;
		},
		destroy() {
			node.removeEventListener('wheel', onWheelCapture, { capture: true });
			node.removeEventListener('wheel', onWheel);
			node.removeEventListener('gesturestart', onGestureStart);
			node.removeEventListener('gesturechange', onGestureChange);
			node.removeEventListener('touchstart', onTouchStart);
			node.removeEventListener('touchmove', onTouchMove);
			node.removeEventListener('touchend', onTouchEnd);
			node.removeEventListener('touchcancel', onTouchEnd);
		}
	};
}

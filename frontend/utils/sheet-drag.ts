/**
 * Dragging a bottom sheet.
 *
 * The sheet follows the finger and, on release, goes where the finger was
 * heading: open further, back to its resting height, or away. The hard part is
 * sharing one finger with a scrolling list: a downward pull moves the sheet
 * only once the list is at its top, an upward pull only while the sheet can
 * still grow, and everything else stays an ordinary scroll. That is decided on
 * the first movement and holds until the finger lifts, because a browser that
 * has started scrolling does not give the touch back.
 */

export type SheetTarget = 'closed' | 'resting' | 'expanded';

/** Finger speed, in px per ms, that counts as a flick whatever the distance. */
const FLICK_SPEED = 0.5;
/** Share of the sheet that has to be pulled down for a slow drag to close it. */
const CLOSE_SHARE = 0.35;
/** Movement before a touch is read as a drag rather than a tap. */
const SLOP = 6;

export interface SheetRelease {
	/** How far below its current position the sheet was pulled; negative when pulled up. */
	offset: number;
	/** Speed at release in px per ms; positive is downwards. */
	velocity: number;
	/** Height of the sheet when the drag started. */
	height: number;
	expanded: boolean;
	/** How much taller the expanded sheet is than the resting one, 0 when it is not. */
	extra: number;
}

/** Where a sheet settles when the finger lets go. */
export function settleSheet({ offset, velocity, height, expanded, extra }: SheetRelease): SheetTarget {
	const here: SheetTarget = expanded ? 'expanded' : 'resting';
	const flick = Math.abs(velocity) >= FLICK_SPEED ? Math.sign(velocity) : 0;

	if (offset < 0) return flick > 0 ? here : flick < 0 || -offset > 40 ? 'expanded' : here;
	// A finger that turned back up means "never mind", however far it had gone.
	if (flick < 0) return here;

	// An expanded sheet comes back to rest first; only a pull past that closes it.
	const step = expanded ? extra : 0;
	const beyond = offset - step;
	if (beyond > (height - step) * CLOSE_SHARE) return 'closed';
	if (step > 0 && beyond < 0) return flick > 0 || offset > step / 2 ? 'resting' : 'expanded';
	if (flick > 0) return 'closed';
	return step > 0 ? 'resting' : here;
}

/** Past where it can go, the sheet still gives a little, so it does not feel stuck. */
export function rubberBand(distance: number): number {
	return Math.sign(distance) * 48 * (1 - 1 / (Math.abs(distance) / 96 + 1));
}

/** Controls that use the finger themselves; a drag never starts on them. */
const OWN_GESTURE = 'input[type="range"], canvas, .monaco-editor, .xterm, [data-sheet-no-drag]';

export interface SheetDragOptions {
	enabled: () => boolean;
	/** Whether the sheet can grow from its current height. */
	canExpand: () => boolean;
	/** A finger landed; it may turn out to be a tap or a scroll. */
	onTouch?: () => void;
	/** It lifted without having dragged the sheet. */
	onRelease?: () => void;
	onStart: () => void;
	/** Distance from where the drag began; negative is upwards. */
	onMove: (offset: number) => void;
	onEnd: (offset: number, velocity: number) => void;
}

/** Whether anything between the finger and the sheet still has content above it. */
function scrolledInside(target: Element | null, sheet: HTMLElement): boolean {
	for (let node = target; node && node !== sheet; node = node.parentElement) {
		if (node.scrollTop > 0 && node.scrollHeight > node.clientHeight) return true;
	}
	return false;
}

/** Make `sheet` draggable by touch anywhere, and by mouse on `[data-sheet-handle]`. */
export function attachSheetDrag(sheet: HTMLElement, options: SheetDragOptions): () => void {
	let startX = 0;
	let startY = 0;
	/** Where the sheet took over; the slop before it must not make it jump. */
	let originY = 0;
	let state: 'idle' | 'deciding' | 'dragging' | 'ignored' = 'idle';
	let target: Element | null = null;
	let onHandle = false;
	let samples: { y: number; at: number }[] = [];

	function begin(x: number, y: number, element: Element | null) {
		target = element;
		onHandle = !!element?.closest('[data-sheet-handle]');
		startX = x;
		startY = y;
		samples = [{ y, at: performance.now() }];
		state = options.enabled() && !element?.closest(OWN_GESTURE) ? 'deciding' : 'ignored';
		if (state === 'deciding') options.onTouch?.();
	}

	/** Returns whether the sheet took the movement. */
	function move(x: number, y: number): boolean {
		if (state === 'deciding') {
			const dx = x - startX;
			const dy = y - startY;
			if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return false;
			const selecting = (window.getSelection()?.toString().length ?? 0) > 0 && !onHandle;
			const mine =
				Math.abs(dy) > Math.abs(dx) &&
				!selecting &&
				(onHandle || (dy > 0 ? !scrolledInside(target, sheet) : options.canExpand()));
			state = mine ? 'dragging' : 'ignored';
			if (!mine) return false;
			originY = y;
			options.onStart();
		}
		if (state !== 'dragging') return false;
		const now = performance.now();
		samples = [...samples.filter((sample) => now - sample.at < 100), { y, at: now }];
		options.onMove(y - originY);
		return true;
	}

	function end(cancelled = false) {
		const dragging = state === 'dragging';
		state = 'idle';
		if (!dragging) {
			options.onRelease?.();
			return;
		}
		const last = samples[samples.length - 1];
		const recent = samples.filter((sample) => performance.now() - sample.at < 100);
		const first = recent[0];
		const elapsed = first ? last.at - first.at : 0;
		const velocity = cancelled || elapsed < 1 ? 0 : (last.y - first.y) / elapsed;
		options.onEnd(cancelled ? 0 : last.y - originY, velocity);
	}

	const onTouchStart = (event: TouchEvent) => {
		if (event.touches.length !== 1) {
			// A second finger is a pinch: let the sheet go back.
			end(true);
			state = 'ignored';
			return;
		}
		begin(event.touches[0].clientX, event.touches[0].clientY, event.target as Element);
	};
	const onTouchMove = (event: TouchEvent) => {
		if (event.touches.length !== 1) return;
		if (move(event.touches[0].clientX, event.touches[0].clientY) && event.cancelable) event.preventDefault();
	};
	const onTouchEnd = () => end();
	const onTouchCancel = () => end(true);

	const onMouseMove = (event: MouseEvent) => move(event.clientX, event.clientY);
	const onMouseUp = () => {
		window.removeEventListener('mousemove', onMouseMove);
		window.removeEventListener('mouseup', onMouseUp);
		end();
	};
	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0 || !(event.target as Element).closest('[data-sheet-handle]')) return;
		begin(event.clientX, event.clientY, event.target as Element);
		window.addEventListener('mousemove', onMouseMove);
		window.addEventListener('mouseup', onMouseUp);
	};

	sheet.addEventListener('touchstart', onTouchStart, { passive: true });
	sheet.addEventListener('touchmove', onTouchMove, { passive: false });
	sheet.addEventListener('touchend', onTouchEnd);
	sheet.addEventListener('touchcancel', onTouchCancel);
	sheet.addEventListener('mousedown', onMouseDown);

	return () => {
		sheet.removeEventListener('touchstart', onTouchStart);
		sheet.removeEventListener('touchmove', onTouchMove);
		sheet.removeEventListener('touchend', onTouchEnd);
		sheet.removeEventListener('touchcancel', onTouchCancel);
		sheet.removeEventListener('mousedown', onMouseDown);
		window.removeEventListener('mousemove', onMouseMove);
		window.removeEventListener('mouseup', onMouseUp);
	};
}

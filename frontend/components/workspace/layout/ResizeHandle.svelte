<!--
  The grip between two parts of the workspace: panels, and the sidebar beside
  them. It reports how far it was dragged; what that resizes is the caller's.
-->
<script lang="ts">
	interface Props {
		/** `x` moves left and right, between things side by side. */
		axis: 'x' | 'y';
		label: string;
		onStart?: () => void;
		/** Pixels from where the drag began. */
		onMove: (distance: number) => void;
		onEnd?: () => void;
		/** Double-click, back to the usual size. */
		onReset?: () => void;
	}

	const { axis, label, onStart, onMove, onEnd, onReset }: Props = $props();

	/** One press of an arrow key. */
	const KEY_STEP = 16;

	let origin = $state<number | null>(null);
	const dragging = $derived(origin !== null);
	const position = (event: PointerEvent) => (axis === 'x' ? event.clientX : event.clientY);

	function start(event: PointerEvent) {
		if (event.button !== 0) return;
		event.preventDefault();
		// Captured: the drag goes on over an iframe or outside the window.
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		origin = position(event);
		onStart?.();
	}

	function end() {
		if (origin === null) return;
		origin = null;
		onEnd?.();
	}

	function handleKeydown(event: KeyboardEvent) {
		const [back, forward] = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
		if (event.key !== back && event.key !== forward) return;
		event.preventDefault();
		onStart?.();
		onMove(event.key === forward ? KEY_STEP : -KEY_STEP);
		onEnd?.();
	}
</script>

<button
	type="button"
	class="flex items-center justify-center shrink-0 relative z-10 p-0 border-none touch-none select-none transition-colors duration-150
		{axis === 'y' ? 'h-3 w-full cursor-row-resize' : 'w-3 h-full cursor-col-resize'}
		{dragging ? 'bg-violet-500/10' : 'bg-transparent hover:bg-violet-500/5'}"
	aria-label={label}
	onpointerdown={start}
	onpointermove={(event) => origin !== null && onMove(position(event) - origin)}
	onpointerup={end}
	onpointercancel={end}
	onlostpointercapture={end}
	ondblclick={onReset}
	onkeydown={handleKeydown}
>
	<span
		class="block rounded transition-all duration-150 {axis === 'y' ? 'h-0.5 w-12' : 'w-0.5 h-12'}
			{dragging ? 'bg-violet-600 scale-110' : 'bg-violet-500/20'}"
	></span>
</button>

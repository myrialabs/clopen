<!--
  The one frame every overlay is drawn in: backdrop, panel, motion, focus,
  Escape, the back button, the keyboard and the safe areas. Modal, Dialog,
  Alert, MenuSurface, ContextMenu, CommandPalette and Lightbox decide what goes
  inside and which shape fits it; none of them builds a layer of its own.

  Shapes
  - `dialog`      a box in the middle of the window.
  - `sheet`       rises from the bottom edge, edge to edge, and follows the
                  finger: pull up to make it taller, down to close it.
  - `fullscreen`  covers the window, for content that needs all of it. It comes
                  in from the side like the next page of an app: rising from the
                  bottom is what a sheet does, and this is not one.

  The shape only changes classes and motion, never the structure, so turning a
  phone or resizing a window keeps what was typed in the panel.

  Render it while open (`{#if isOpen}`): it plays its own closing motion.
-->
<script lang="ts" module>
	export type OverlayMode = 'dialog' | 'sheet' | 'fullscreen';

	/** Stacking order, lowest first. */
	const LEVELS = { modal: 150, menu: 200, dialog: 10000, context: 10001, palette: 10100 } as const;
	export type OverlayLevel = keyof typeof LEVELS;

	/** Share of the free height a sheet takes at rest; taller content waits for a pull up. */
	const RESTING_SHARE = 0.75;
</script>

<script lang="ts">
	import { flushSync, onMount, untrack } from 'svelte';
	import { fade } from 'svelte/transition';
	import { prefersReducedMotion } from 'svelte/motion';
	import { cubicOut, linear } from 'svelte/easing';
	import { portal } from '$frontend/utils/portal';
	import { openOverlayLayer } from '$frontend/utils/overlay-layers';
	import { attachSheetDrag, rubberBand, settleSheet } from '$frontend/utils/sheet-drag';
	import { springMotion } from '$frontend/utils/spring';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';

	interface Props {
		mode: OverlayMode;
		level?: OverlayLevel;
		onClose: () => void;
		/** What the back button does here, when it is not simply closing. */
		onBack?: () => void;
		/** False for something that has to be answered: no backdrop tap, pull or back button. */
		closable?: boolean;
		/** Keys nothing inside handled, while this is the top layer. */
		onKeydown?: (event: KeyboardEvent) => void;
		onPanelKeydown?: (event: KeyboardEvent) => void;
		initialFocus?: () => HTMLElement | null | undefined;
		/** The opening motion is over; the moment to build something expensive. */
		onOpened?: () => void;
		/** Classes of the box in the middle of the window. A sheet has its own look. */
		dialogClass?: string;
		/** Classes of the panel when it covers the window. */
		fullscreenClass?: string;
		role?: 'dialog' | 'alertdialog';
		label?: string;
		labelledby?: string;
		describedby?: string;
		panel?: HTMLDivElement;
		children: import('svelte').Snippet;
	}

	let {
		mode,
		level = 'modal',
		onClose,
		onBack,
		closable = true,
		onKeydown,
		onPanelKeydown,
		initialFocus,
		onOpened,
		dialogClass = '',
		fullscreenClass = '',
		role = 'dialog',
		label,
		labelledby,
		describedby,
		panel = $bindable(),
		children
	}: Props = $props();

	let container = $state<HTMLDivElement>();
	let frame = $state<HTMLDivElement>();
	let backdrop = $state<HTMLDivElement>();

	// ── Layer ──
	let release: (() => void) | null = null;

	function register() {
		if (release || !container) return;
		release = openOverlayLayer(container, {
			onKeydown: (event) => onKeydown?.(event),
			onBack: () => {
				if (closable) (onBack ?? onClose)();
			},
			initialFocus: () => initialFocus?.() ?? panel
		});
	}

	// Released when it starts to leave, not when it is gone: until then it would
	// hold the focus and the keys of whatever replaced it.
	function unregister() {
		release?.();
		release = null;
	}

	onMount(() => {
		register();
		return unregister;
	});

	// ── Sheet ──
	//
	// A sheet moves by its position alone. Changing its height makes the browser
	// lay out everything in it again, which cannot keep up with a finger, so the
	// height changes once: before the sheet is pulled taller, with the part that
	// is not pulled up yet waiting below the window, or after it came back down.
	let expanded = $state(false);
	/** Laid out at its full height while being pulled there. */
	let lifted = $state(false);
	/** Distance below its place, in px. Not reactive: a drag writes it straight to the element. */
	let y = 0;
	/** How much of a tall sheet lies below the window when it is at rest. */
	let extra = 0;
	/** Speed the finger left with, for the closing motion to carry on from. */
	let releaseVelocity = 0;
	let settling: Animation[] = [];
	let frameRequest = 0;
	let leaving = false;
	let suppressTap = false;

	const isSheet = $derived(mode === 'sheet');
	/** A keyboard leaves too little room to hold any of it back. */
	const tall = $derived(expanded || lifted || viewport.keyboardOpen);

	function fullHeight(): number {
		if (!frame) return 0;
		return frame.clientHeight - parseFloat(getComputedStyle(frame).paddingTop);
	}

	/** The content is taller than the resting sheet shows. */
	function canExpand(): boolean {
		return !tall && !!panel && panel.offsetHeight >= Math.floor(fullHeight() * RESTING_SHARE) - 1;
	}

	function measureExtra(): number {
		if (!panel || !tall || viewport.keyboardOpen) return 0;
		return Math.max(0, panel.offsetHeight - Math.floor(fullHeight() * RESTING_SHARE));
	}

	/** Buttons at the bottom of a tall sheet, which stay in view while part of it is below the window. */
	const footer = () => panel?.querySelector<HTMLElement>('[data-sheet-footer]') ?? null;
	const shift = (distance: number) => `translate3d(0, ${distance}px, 0)`;
	const footerShift = (position: number) => shift(-Math.max(0, Math.min(position, extra)));
	/** The page behind comes back into the light as the sheet is pulled away. */
	const light = (position: number) => {
		const visible = (panel?.offsetHeight ?? 0) - extra;
		return visible > 0 ? Math.min(1, Math.max(0, 1 - (position - extra) / visible)) : 1;
	};

	function place(position: number) {
		y = position;
		if (panel) panel.style.transform = position === 0 ? '' : shift(position);
		if (backdrop) backdrop.style.opacity = position > extra ? String(light(position)) : '';
		const pinned = footer();
		if (pinned) pinned.style.transform = position === 0 || extra === 0 ? '' : footerShift(position);
	}

	/** Gives the moving parts a layer of their own, before the first movement needs it. */
	function promote(on: boolean) {
		if (panel) panel.style.willChange = on ? 'transform' : '';
		if (backdrop) backdrop.style.willChange = on ? 'opacity' : '';
	}

	/** Stop where it is now, wherever a motion had brought it. */
	function halt() {
		cancelAnimationFrame(frameRequest);
		if (settling.length === 0 || !panel) return;
		const now = new DOMMatrixReadOnly(getComputedStyle(panel).transform).m42;
		for (const animation of settling) {
			animation.onfinish = null;
			animation.cancel();
		}
		settling = [];
		place(now);
	}

	function settleAt(target: number, velocity: number, done?: () => void) {
		halt();
		if (!panel) return;
		const from = y;
		const { positions, duration } = springMotion(from, target, velocity);
		const finish = () => {
			settling = [];
			done?.();
			promote(false);
		};
		place(target);
		if (from === target || prefersReducedMotion.current) return finish();
		const timing = { duration, easing: 'linear' };
		const main = panel.animate({ transform: positions.map(shift) }, timing);
		settling = [main];
		if (backdrop && Math.max(from, target) > extra) settling.push(backdrop.animate({ opacity: positions.map(light) }, timing));
		const pinned = footer();
		if (pinned && extra > 0) settling.push(pinned.animate({ transform: positions.map(footerShift) }, timing));
		main.onfinish = finish;
	}

	/** Lay the sheet out at its full height without moving what is on screen. */
	function lift() {
		if (!panel) return;
		const before = panel.offsetHeight;
		lifted = true;
		flushSync();
		extra = Math.max(0, panel.offsetHeight - before);
		place(y + extra);
	}

	function settleExpanded(velocity: number) {
		settleAt(0, velocity, () => {
			expanded = true;
			lifted = false;
		});
	}

	function settleResting(velocity: number) {
		if (!tall || viewport.keyboardOpen) return settleAt(0, velocity);
		settleAt(extra, velocity, () => {
			expanded = false;
			lifted = false;
			flushSync();
			extra = 0;
			place(0);
		});
	}

	$effect(() => {
		const element = panel;
		if (!element || !isSheet) return;
		return untrack(() => {
			let startY = 0;
			let growable = false;
			let next = 0;

			const follow = () => {
				let position = startY + next;
				if (position < 0 && growable && !tall) {
					lift();
					startY += extra;
					position += extra;
				}
				if (position < 0) position = rubberBand(position);
				else if (!closable && position > extra) position = extra + rubberBand(position - extra);
				place(position);
			};

			const detach = attachSheetDrag(element, {
				enabled: () => !leaving,
				canExpand,
				onTouch: () => promote(true),
				onStart: () => {
					halt();
					extra = measureExtra();
					startY = y;
					growable = canExpand();
					suppressTap = true;
				},
				// A finger reports more often than the screen draws; only the last one counts.
				onMove: (distance) => {
					next = distance;
					cancelAnimationFrame(frameRequest);
					frameRequest = requestAnimationFrame(follow);
				},
				onEnd: (distance, velocity) => {
					cancelAnimationFrame(frameRequest);
					next = distance;
					follow();
					setTimeout(() => (suppressTap = false));
					const target = settleSheet({ offset: y, velocity, height: element.offsetHeight, expanded: tall, extra });
					if (target === 'closed' && closable) {
						// The closing motion starts from here. An owner that keeps it open
						// (unsaved changes) gets the sheet back in place.
						releaseVelocity = velocity;
						onClose();
						requestAnimationFrame(() => {
							releaseVelocity = 0;
							if (!leaving) settleResting(0);
						});
						return;
					}
					if (target === 'expanded' && tall) settleExpanded(velocity);
					else settleResting(velocity);
				},
				onRelease: () => {
					if (settling.length === 0 && !leaving) promote(false);
				}
			});
			return () => {
				detach();
				cancelAnimationFrame(frameRequest);
			};
		});
	});

	function toggleHeight() {
		if (suppressTap) return;
		halt();
		if (expanded) {
			extra = measureExtra();
			settleResting(0);
		} else if (canExpand()) {
			lift();
			settleExpanded(0);
		}
	}

	// iOS moves the page to a focused field before it has resized anything, which
	// leaves the field behind the keyboard once the sheet has.
	$effect(() => {
		if (!viewport.keyboardOpen) return;
		const timer = setTimeout(() => {
			const active = document.activeElement;
			if (active instanceof HTMLElement && panel?.contains(active)) active.scrollIntoView({ block: 'nearest' });
		}, 80);
		return () => clearTimeout(timer);
	});

	// ── Motion ──
	/** Fast off the mark, long to come to rest: how sheets move on a phone. */
	const settle = (t: number) => 1 - Math.pow(1 - t, 4.5);

	function present(node: HTMLElement, _: undefined, { direction }: { direction?: 'in' | 'out' | 'both' } = {}) {
		const opening = direction !== 'out';
		if (prefersReducedMotion.current) return { duration: 150, css: (t: number) => `opacity: ${t}` };
		if (mode === 'dialog') {
			return {
				duration: opening ? 200 : 150,
				easing: cubicOut,
				css: (t: number) => `transform: scale(${0.95 + 0.05 * t}); opacity: ${t}`
			};
		}
		if (mode === 'fullscreen') {
			return {
				duration: opening ? 340 : 240,
				easing: opening ? settle : cubicOut,
				css: (_t: number, u: number) => `transform: translateX(${u * 100}%)`
			};
		}
		// Closing goes on from wherever the finger or a motion left it, at that speed.
		if (!opening) halt();
		const height = node.offsetHeight;
		const { positions, duration } = opening ? springMotion(height, 0) : leavingMotion(height);
		const last = positions.length - 1;
		return {
			duration,
			easing: linear,
			css: (t: number) => {
				const at = (opening ? t : 1 - t) * last;
				const before = Math.floor(at);
				const position = positions[before] + (positions[Math.min(before + 1, last)] - positions[before]) * (at - before);
				return `transform: ${shift(Math.min(position, height))}`;
			}
		};
	}

	/** Aimed past the edge and cut off there: a spring slows down on arrival, and out of sight that is only waiting. */
	function leavingMotion(height: number) {
		const { positions, duration } = springMotion(y, height * 1.25, Math.max(releaseVelocity, 0));
		const gone = positions.findIndex((position) => position >= height);
		if (gone < 1) return { positions, duration };
		return { positions: positions.slice(0, gone + 1), duration: (duration * gone) / (positions.length - 1) };
	}

	function handleClick(event: MouseEvent) {
		if (closable && (event.target === frame || event.target === backdrop)) onClose();
	}

	// The shadow is the sheet's own colour below it: pulled up past its end, it must not come off the edge.
	const panelClass = $derived(
		mode === 'dialog'
			? dialogClass
			: mode === 'fullscreen'
				? `${fullscreenClass} flex flex-col w-full! max-w-full! h-full! max-h-full! rounded-none! border-0! shadow-none! overflow-hidden pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]`
				: 'flex flex-col w-full bg-white dark:bg-slate-900 rounded-t-2xl shadow-[0_6rem_0_var(--color-white)] dark:shadow-[0_6rem_0_var(--color-slate-900)] overflow-hidden wrap-anywhere pb-[env(safe-area-inset-bottom)]'
	);
</script>

<div
	bind:this={container}
	use:portal
	class="outline-none fixed inset-0"
	style:z-index={LEVELS[level]}
	{role}
	aria-modal="true"
	aria-label={label}
	aria-labelledby={labelledby}
	aria-describedby={describedby}
	tabindex="-1"
	onclick={handleClick}
>
	<div
		bind:this={backdrop}
		class="absolute inset-0 {mode === 'dialog' ? 'bg-black/60 dark:bg-slate-900/70 backdrop-blur-sm' : 'bg-black/50'}"
		aria-hidden="true"
		in:fade|global={{ duration: 200, easing: cubicOut }}
		out:fade|global={{ duration: 180, easing: cubicOut }}
	></div>
	<!-- Laid out in the part of the window a keyboard leaves visible. -->
	<div
		bind:this={frame}
		class="absolute inset-x-0 top-(--view-top,0px) bottom-(--view-bottom,0px) flex justify-center
			{mode === 'dialog' ? 'items-center p-4' : ''}
			{isSheet ? 'items-end pt-[calc(env(safe-area-inset-top)+1rem)] px-[env(safe-area-inset-left)]' : ''}"
	>
		<div
			bind:this={panel}
			class="outline-none {panelClass}"
			style:max-height={isSheet ? (tall ? '100%' : `${RESTING_SHARE * 100}%`) : undefined}
			role="document"
			tabindex="-1"
			onclick={(event) => event.stopPropagation()}
			onkeydown={onPanelKeydown ?? ((event) => event.stopPropagation())}
			in:present|global
			out:present|global
			onintrostart={() => {
				// Reopened while it was leaving.
				if (!leaving) return;
				leaving = false;
				if (container) container.style.pointerEvents = '';
				extra = 0;
				place(0);
				register();
			}}
			onintroend={() => onOpened?.()}
			onoutrostart={() => {
				leaving = true;
				// The page behind takes taps again as soon as the overlay is on its way out.
				if (container) container.style.pointerEvents = 'none';
				unregister();
			}}
		>
			{#if isSheet}
				<button
					type="button"
					data-sheet-handle
					class="shrink-0 flex justify-center w-full pt-2.5 pb-2 bg-transparent border-none cursor-grab active:cursor-grabbing touch-none"
					tabindex="-1"
					aria-hidden="true"
					onclick={toggleHeight}
				>
					<span class="w-10 h-1 rounded-full bg-slate-300 dark:bg-slate-600"></span>
				</button>
			{/if}
			{@render children()}
		</div>
	</div>
</div>

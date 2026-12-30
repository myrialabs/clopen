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
	import { onMount, untrack } from 'svelte';
	import { fade } from 'svelte/transition';
	import { prefersReducedMotion } from 'svelte/motion';
	import { cubicOut } from 'svelte/easing';
	import { portal } from '$frontend/utils/portal';
	import { openOverlayLayer } from '$frontend/utils/overlay-layers';
	import { attachSheetDrag, rubberBand, settleSheet } from '$frontend/utils/sheet-drag';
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
	/** Distance below its place, while pulled down. */
	let offset = $state(0);
	/** Height while being pulled taller, in px. */
	let pulledHeight = $state<number | null>(null);
	let expanded = $state(false);
	let dragging = $state(false);
	let leaving = false;
	let suppressTap = false;

	const isSheet = $derived(mode === 'sheet');
	/** The page behind comes back into the light as the sheet is pulled away. */
	const dim = $derived(isSheet && offset > 0 && panel ? Math.max(0, 1 - offset / panel.offsetHeight) : 1);
	/** A keyboard leaves too little room to hold any of it back. */
	const tall = $derived(expanded || viewport.keyboardOpen);
	const maxHeight = $derived(pulledHeight !== null ? `${pulledHeight}px` : tall ? '100%' : `${RESTING_SHARE * 100}%`);

	function fullHeight(): number {
		if (!frame) return 0;
		return frame.clientHeight - parseFloat(getComputedStyle(frame).paddingTop);
	}

	/** The content is taller than the resting sheet shows. */
	function canExpand(): boolean {
		return !tall && !!panel && panel.offsetHeight >= Math.floor(fullHeight() * RESTING_SHARE) - 1;
	}

	$effect(() => {
		const element = panel;
		if (!element || !isSheet) return;
		return untrack(() => {
			let startHeight = 0;
			let growable = false;
			return attachSheetDrag(element, {
				enabled: () => !leaving,
				canExpand,
				onStart: () => {
					startHeight = element.offsetHeight;
					growable = canExpand();
					dragging = true;
					suppressTap = true;
				},
				onMove: (distance) => {
					if (distance >= 0) {
						pulledHeight = null;
						offset = closable || expanded ? distance : rubberBand(distance);
					} else if (growable) {
						offset = 0;
						pulledHeight = Math.min(startHeight - distance, fullHeight());
					} else {
						offset = rubberBand(distance);
					}
				},
				onEnd: (distance, velocity) => {
					dragging = false;
					pulledHeight = null;
					setTimeout(() => (suppressTap = false));
					const target = settleSheet({
						offset: distance,
						velocity,
						height: startHeight,
						expanded,
						extra: expanded ? Math.max(0, startHeight - fullHeight() * RESTING_SHARE) : 0
					});
					if (target === 'closed' && closable) {
						// The closing motion starts from here, so the offset stays. An owner
						// that keeps it open (unsaved changes) gets the sheet back in place.
						onClose();
						requestAnimationFrame(() => {
							if (!leaving) offset = 0;
						});
						return;
					}
					if (target === 'expanded') expanded = growable || expanded;
					else expanded = false;
					offset = 0;
				}
			});
		});
	});

	function toggleHeight() {
		if (suppressTap) return;
		if (expanded) expanded = false;
		else if (canExpand()) expanded = true;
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
		if (prefersReducedMotion.current) return { duration: 0 };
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
		const from = opening ? 0 : offset;
		const height = node.offsetHeight;
		// Let go halfway down, it has half the way left and takes less time for it.
		const left = Math.max(0, 1 - from / height);
		return {
			duration: opening ? 380 : 120 + 140 * left,
			easing: opening ? settle : cubicOut,
			css: (t: number, u: number) => `transform: translateY(${from * t + height * u}px)`
		};
	}

	function handleClick(event: MouseEvent) {
		if (closable && (event.target === frame || event.target === backdrop)) onClose();
	}

	const panelClass = $derived(
		mode === 'dialog'
			? dialogClass
			: mode === 'fullscreen'
				? `${fullscreenClass} flex flex-col w-full! max-w-full! h-full! max-h-full! rounded-none! border-0! shadow-none! overflow-hidden pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]`
				: 'flex flex-col w-full bg-white dark:bg-slate-900 rounded-t-2xl shadow-2xl overflow-hidden wrap-anywhere pb-[env(safe-area-inset-bottom)]'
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
		style:opacity={dim < 1 ? dim : undefined}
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
			class="outline-none {panelClass} {isSheet && !dragging ? 'transition-[max-height,transform] duration-350 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none' : ''}"
			style:max-height={isSheet ? maxHeight : undefined}
			style:transform={isSheet && offset !== 0 ? `translateY(${offset}px)` : undefined}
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
				offset = 0;
				register();
			}}
			onintroend={() => onOpened?.()}
			onoutrostart={() => {
				leaving = true;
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

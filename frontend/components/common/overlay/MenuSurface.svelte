<script lang="ts">
	/**
	 * One popover surface for every menu in this feature.
	 *
	 * It exists because the same mistakes were being repeated per menu:
	 *
	 *  - APPEARING WITHOUT A TRANSITION. A panel that pops into place reads as a
	 *    glitch rather than as a response to the click.
	 *  - A FIXED SIDE. `right-0` is correct next to the right edge of a modal and
	 *    wrong everywhere else; a menu anchored on the left of a wide screen ran
	 *    off the window. The side is a measurement, not a constant.
	 *  - BEING CUT OFF OR COVERED. An absolutely positioned menu is clipped by
	 *    every `overflow-hidden` ancestor, and even a `fixed` one stays inside
	 *    its panel's stacking context, so the panel beside it paints over it.
	 *
	 * So the surface is portaled to the body and placed from a MEASUREMENT of
	 * the trigger — its declared parent. The portal remembers that parent as
	 * the menu's owner, so `use:clickOutside` on the trigger's wrapper still
	 * treats a click inside the menu as inside.
	 *
	 * A phone gets a bottom sheet instead: a small popover under a fingertip is covered by that finger, and
	 * a sheet has full-width rows where the thumb already is.
	 */
	import { scale } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import { portal, portalOwner } from '$frontend/utils/portal';
	import { clearsSearch, isBehindOverlay } from '$frontend/utils/overlay-layers';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import OverlaySurface from './OverlaySurface.svelte';

	interface Props {
		/** Side to prefer when there is room for either. */
		prefer?: 'start' | 'end';
		/** Width utility class — the menu sizes itself, the caller says how wide. */
		width?: string;
		class?: string;
		/** Escape (and a tap on the sheet's backdrop) closes the menu through this. */
		onClose: () => void;
		/** Open at this point instead of beside the parent, for a right-click. */
		at?: { x: number; y: number } | null;
		/** Accessible name of the surface. */
		label?: string;
		/** Shown above the sheet: what the menu acts on, which the sheet may cover. */
		heading?: string;
		children: import('svelte').Snippet;
	}

	const {
		prefer = 'end',
		width = 'w-48',
		class: extra = '',
		onClose,
		at = null,
		label,
		heading,
		children
	}: Props = $props();

	/** Space to leave between the menu and the window edge. */
	const GUTTER = 8;
	/** Space between the menu and the control that opened it. */
	const OFFSET = 4;

	const asSheet = $derived(viewport.isPhone);

	interface Placement {
		left: number;
		top: number;
		maxHeight: number;
		origin: string;
	}

	let element = $state<HTMLElement | null>(null);
	let placement = $state<Placement | null>(null);

	/**
	 * Measure the trigger, then decide.
	 *
	 * The menu's own size comes from its layout properties rather than from a
	 * rect: the open transition scales the element, and a rect taken
	 * mid-transition reports the scaled box, which would place the menu against
	 * a size it is about to stop having.
	 */
	function place() {
		const node = element;
		// The portal may already have moved the node to the body.
		const anchor = node ? (portalOwner(node) ?? node.parentElement) : null;
		if (!node || !anchor || !anchor.isConnected) return;

		const trigger = at ? new DOMRect(at.x, at.y, 0, 0) : anchor.getBoundingClientRect();
		const width = node.offsetWidth;
		// `scrollHeight` too: a placement that capped the menu would otherwise be
		// re-measured at its capped size and could never grow back when the room
		// returns.
		const height = Math.max(node.offsetHeight, node.scrollHeight);
		// The visible region, not the layout viewport: a phone keyboard or a
		// pinch zoom shrinks what can be seen without resizing the window.
		const view = window.visualViewport;
		const viewLeft = view?.offsetLeft ?? 0;
		const viewTop = view?.offsetTop ?? 0;
		const viewRight = viewLeft + (view?.width ?? window.innerWidth);
		const viewBottom = viewTop + (view?.height ?? window.innerHeight);

		// Horizontal: start the preferred way round, then flip only if that side
		// overflows and the other one does not.
		let left = prefer === 'end' ? trigger.right - width : trigger.left;
		if (left + width > viewRight - GUTTER && trigger.right - width >= viewLeft + GUTTER) {
			left = trigger.right - width;
		} else if (left < viewLeft + GUTTER && trigger.left + width <= viewRight - GUTTER) {
			left = trigger.left;
		}
		// A menu wider than the room on either side is clamped rather than left
		// hanging off the window.
		left = Math.min(Math.max(left, viewLeft + GUTTER), Math.max(viewLeft + GUTTER, viewRight - width - GUTTER));

		// Vertical: below unless below does not fit and above does.
		const below = trigger.bottom + OFFSET;
		const roomBelow = viewBottom - below - GUTTER;
		const roomAbove = trigger.top - OFFSET - GUTTER - viewTop;
		const goAbove = height > roomBelow && roomAbove > roomBelow;

		const top = goAbove ? Math.max(viewTop + GUTTER, trigger.top - OFFSET - height) : below;
		const maxHeight = Math.max(120, goAbove ? roomAbove : roomBelow);

		placement = {
			left,
			top,
			maxHeight,
			origin: `${prefer === 'end' && left > trigger.left ? 'right' : 'left'} ${goAbove ? 'bottom' : 'top'}`
		};
	}

	$effect(() => {
		if (asSheet) return;
		place();

		// A fixed menu does not travel with a scrolling list, so it is replaced
		// on every scroll — capture, because the scroll that matters is usually
		// an inner container's rather than the window's.
		const onMove = () => place();
		const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onMove) : null;
		if (element) resizeObserver?.observe(element);
		// Focus usually stays on the button that opened the menu, so Escape is
		// taken from the window — before an enclosing modal reads it as its own.
		const onEscape = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && element && !isBehindOverlay(element) && !clearsSearch(event)) handleKeydown(event);
		};
		window.addEventListener('keydown', onEscape, true);
		window.addEventListener('scroll', onMove, true);
		window.addEventListener('resize', onMove);
		window.visualViewport?.addEventListener('resize', onMove);
		window.visualViewport?.addEventListener('scroll', onMove);
		return () => {
			resizeObserver?.disconnect();
			window.removeEventListener('keydown', onEscape, true);
			window.removeEventListener('scroll', onMove, true);
			window.removeEventListener('resize', onMove);
			window.visualViewport?.removeEventListener('resize', onMove);
			window.visualViewport?.removeEventListener('scroll', onMove);
		};
	});

	// The menu no longer sits inside the control's DOM, so a key pressed in it
	// would bubble to the body and reach whatever listens there — an enclosing
	// modal would take Escape as its own.
	function handleKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape') return;
		event.preventDefault();
		event.stopPropagation();
		onClose();
	}
</script>

{#if asSheet}
	<OverlaySurface mode="sheet" level="menu" onClose={() => onClose()} onPanelKeydown={handleKeydown} onKeydown={handleKeydown} {label}>
		{#if heading}
			<div class="px-4 pb-2 text-sm font-semibold text-slate-900 dark:text-slate-100 truncate shrink-0" data-sheet-handle>{heading}</div>
		{/if}
		<div class="overflow-y-auto overflow-x-hidden overscroll-contain pb-2 sheet-menu {extra} max-h-none!">
			{@render children()}
		</div>
	</OverlaySurface>
{:else}
	<div
		bind:this={element}
		use:portal
		class="fixed z-[200] {width} max-w-[calc(100vw-1rem)] bg-white dark:bg-slate-800 border border-violet-500/20 rounded-lg shadow-2xl shadow-slate-900/20 dark:shadow-black/40 overflow-y-auto overflow-x-hidden {extra}"
		style:left="{placement?.left ?? 0}px"
		style:top="{placement?.top ?? 0}px"
		style:max-height={placement ? `${placement.maxHeight}px` : undefined}
		style:transform-origin={placement?.origin ?? 'left top'}
		style:visibility={placement ? 'visible' : 'hidden'}
		role="presentation"
		aria-label={label}
		onkeydown={handleKeydown}
		transition:scale|global={{ duration: 130, easing: cubicOut, start: 0.96, opacity: 0 }}
	>
		{@render children()}
	</div>
{/if}

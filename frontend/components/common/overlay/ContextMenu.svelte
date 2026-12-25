<!--
  A context menu opened at a point — a right-click, a long-press, a ⋯ button.

  Two presentations, because one shape does not fit both kinds of hand:

  - POPOVER at the pointer. It flips up or left rather than sliding when the
    point is near an edge, so the thing that was clicked stays visible, and it
    grows out of the corner it flipped to.
  - SHEET from the bottom on a touchscreen. A small menu under a fingertip is
    covered by that finger and its rows are too short to hit; a sheet has
    full-width rows and sits where the thumb already is.

  `presentation="auto"` picks the sheet on a coarse pointer.

  An item with `children` opens them in place of the list, with a row back
  to the parent on top. A flyout beside the menu would not fit a sheet, and
  would need the pointer to travel diagonally without leaving it; drilling in
  works the same way under a finger, a mouse and the arrow keys.
-->
<script lang="ts" module>
	import type { IconName } from '$shared/types/ui/icons';

	export type ContextMenuEntry =
		| {
				type?: 'item';
				id: string;
				label: string;
				icon?: IconName;
				danger?: boolean;
				/** Shown with a tick — the current choice in a set. */
				checked?: boolean;
				disabled?: boolean;
				/** Secondary text on the right, in monospace — what the item will write. */
				hint?: string;
				/** Opens these instead of selecting the item. */
				children?: ContextMenuEntry[];
		  }
		| { type: 'separator' }
		| { type: 'label'; label: string };

	export type ContextMenuItem = Extract<ContextMenuEntry, { id: string }>;
</script>

<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { fade, fly, scale } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import { portal } from '$frontend/utils/portal';
	import Icon from '$frontend/components/common/display/Icon.svelte';

	interface Props {
		items: ContextMenuEntry[];
		x: number;
		y: number;
		onSelect: (id: string) => void;
		onClose: () => void;
		presentation?: 'popover' | 'sheet' | 'auto';
		/** Heading of the sheet; also the menu's accessible name. */
		title?: string;
	}

	const { items, x, y, onSelect, onClose, presentation = 'popover', title }: Props = $props();

	/** Space kept between the menu and the window edge. */
	const GUTTER = 8;

	const isTouch =
		typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
	const asSheet = $derived(presentation === 'sheet' || (presentation === 'auto' && isTouch));

	let menuElement = $state<HTMLDivElement>();
	let highlightedId = $state<string | null>(null);
	let placement = $state<{ left: number; top: number; maxHeight: number; origin: string } | null>(null);
	/** The submenus drilled into, outermost first; empty at the top level. */
	let trail = $state<ContextMenuItem[]>([]);

	/** An item was picked: the menu goes at once instead of fading over what the item opened. */
	let chosen = $state(false);
	/** What had focus before the menu took it. */
	let previousFocus: HTMLElement | null = null;

	const parent = $derived(trail.length > 0 ? trail[trail.length - 1] : null);
	const visible = $derived(parent?.children ?? items);
	const BACK_ID = '\u0000back';

	// A new list starts at its top level: the menu reopened on another row, or
	// one that learned more while open and may no longer fit where it stands.
	$effect(() => {
		void items;
		trail = [];
		chosen = false;
		untrack(() => {
			if (placement && !asSheet) void tick().then(place);
		});
	});

	const selectable = $derived([
		...(parent ? [{ id: BACK_ID, label: parent.label } satisfies ContextMenuItem] : []),
		...visible.filter((entry): entry is ContextMenuItem => 'id' in entry && !entry.disabled)
	]);

	/**
	 * Place the popover at the point, flipping each axis that would overflow.
	 *
	 * The size comes from layout properties, not a rect: the open transition
	 * scales the element, and a mid-transition rect is the scaled box.
	 */
	function place() {
		const node = menuElement;
		if (!node) return;
		const width = node.offsetWidth;
		const height = Math.max(node.offsetHeight, node.scrollHeight);
		const viewportWidth = window.innerWidth;
		const viewportHeight = window.innerHeight;

		const flipX = x + width > viewportWidth - GUTTER && x - width >= GUTTER;
		const flipY = y + height > viewportHeight - GUTTER && y - height >= GUTTER;

		const left = Math.min(Math.max(flipX ? x - width : x, GUTTER), Math.max(GUTTER, viewportWidth - width - GUTTER));
		const top = Math.min(Math.max(flipY ? y - height : y, GUTTER), Math.max(GUTTER, viewportHeight - height - GUTTER));

		placement = {
			left,
			top,
			maxHeight: viewportHeight - GUTTER * 2,
			origin: `${flipX ? 'right' : 'left'} ${flipY ? 'bottom' : 'top'}`
		};
	}

	function choose(item: ContextMenuItem) {
		if (item.disabled) return;
		if (item.id === BACK_ID) {
			back();
			return;
		}
		if (item.children) {
			enter(item);
			return;
		}
		// Focus goes back before the action runs, not after the menu is gone: an
		// action that opens a dialog must find it on the row, to return it there
		// later, and must not have it taken from the dialog's input.
		chosen = true;
		restoreFocus();
		try {
			onSelect(item.id);
		} finally {
			onClose();
		}
	}

	/** Back to where the user was, unless that would raise a phone keyboard. */
	function restoreFocus() {
		if (!isTouch && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
	}

	function dismissByKey() {
		restoreFocus();
		onClose();
	}

	/** Re-fit the popover and put the keyboard on the first row of the new list. */
	function afterDrill(focusId: string | null) {
		void tick().then(() => {
			if (!asSheet) place();
			highlightedId = focusId;
			const target = focusId
				? menuElement?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(focusId)}"]`)
				: null;
			(target ?? menuElement)?.focus({ preventScroll: true });
		});
	}

	function enter(item: ContextMenuItem) {
		trail = [...trail, item];
		const first = item.children?.find((entry): entry is ContextMenuItem => 'id' in entry && !entry.disabled);
		afterDrill(first?.id ?? null);
	}

	function back() {
		const left = trail[trail.length - 1];
		trail = trail.slice(0, -1);
		afterDrill(left?.id ?? null);
	}

	function move(step: 1 | -1 | 'first' | 'last') {
		const list = selectable;
		if (list.length === 0) return;
		const index = list.findIndex((item) => item.id === highlightedId);
		let next: number;
		if (step === 'first') next = 0;
		else if (step === 'last') next = list.length - 1;
		else if (index === -1) next = step === 1 ? 0 : list.length - 1;
		else next = (index + step + list.length) % list.length;
		highlightedId = list[next].id;
		menuElement?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(highlightedId)}"]`)?.focus();
	}

	function handleKeydown(event: KeyboardEvent) {
		// Stopped here so a modal underneath does not take Escape as its own.
		event.stopPropagation();
		switch (event.key) {
			case 'ArrowDown':
				event.preventDefault();
				move(1);
				break;
			case 'ArrowUp':
				event.preventDefault();
				move(-1);
				break;
			case 'Home':
				event.preventDefault();
				move('first');
				break;
			case 'End':
				event.preventDefault();
				move('last');
				break;
			case 'Enter':
			case ' ': {
				event.preventDefault();
				const item = selectable.find((entry) => entry.id === highlightedId);
				if (item) choose(item);
				break;
			}
			case 'ArrowRight': {
				const item = selectable.find((entry) => entry.id === highlightedId);
				if (item?.children) {
					event.preventDefault();
					enter(item);
				}
				break;
			}
			case 'ArrowLeft':
			case 'Backspace':
				if (parent) {
					event.preventDefault();
					back();
				}
				break;
			case 'Escape':
			case 'Tab':
				event.preventDefault();
				dismissByKey();
				break;
		}
	}

	$effect(() => {
		const sheet = asSheet;
		previousFocus = document.activeElement as HTMLElement | null;

		if (!sheet) place();
		// After the placement is on screen: until then the popover is hidden, and
		// a hidden element refuses focus, leaving the arrows and Enter on the row.
		let closed = false;
		void tick().then(() => {
			if (!closed) menuElement?.focus({ preventScroll: true });
		});

		const isInside = (event: Event) => !!menuElement && menuElement.contains(event.target as Node);
		const dismissOutside = (event: Event) => {
			if (!isInside(event)) onClose();
		};
		// A popover is pinned to a point on screen, so anything that moves the
		// content under it detaches it from what it was opened on.
		const dismissOnScroll = (event: Event) => {
			if (!isInside(event)) onClose();
		};
		const dismiss = () => onClose();
		// Escape while focus is still elsewhere (the menu opened from a pointer
		// the page kept focus for).
		const escape = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			event.preventDefault();
			event.stopPropagation();
			dismissByKey();
		};

		// Deferred so the gesture that opened the menu does not close it again.
		const timer = setTimeout(() => {
			document.addEventListener('pointerdown', dismissOutside, true);
			document.addEventListener('contextmenu', dismissOutside, true);
			if (!sheet) document.addEventListener('scroll', dismissOnScroll, true);
		}, 0);
		window.addEventListener('keydown', escape, true);
		window.addEventListener('blur', dismiss);
		// Not on a touchscreen: the on-screen keyboard resizes the window, and
		// the menu would close the moment it opened.
		if (!sheet && !isTouch) window.addEventListener('resize', dismiss);

		return () => {
			closed = true;
			clearTimeout(timer);
			document.removeEventListener('pointerdown', dismissOutside, true);
			document.removeEventListener('contextmenu', dismissOutside, true);
			document.removeEventListener('scroll', dismissOnScroll, true);
			window.removeEventListener('keydown', escape, true);
			window.removeEventListener('blur', dismiss);
			window.removeEventListener('resize', dismiss);
			// Only when focus is lost with the menu: by now the closing transition
			// has run, and the user or a dialog may have put it somewhere else.
			const active = document.activeElement;
			if (!active || active === document.body || menuElement?.contains(active)) restoreFocus();
		};
	});
</script>

{#snippet entries(rowClass: string)}
	{#if parent}
		<button
			type="button"
			data-item-id={BACK_ID}
			role="menuitem"
			tabindex="-1"
			class="flex items-center gap-2.5 w-full text-left px-3 {rowClass} border-none cursor-pointer outline-none transition-colors duration-100 font-semibold text-slate-900 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700/60 focus-visible:bg-slate-100 dark:focus-visible:bg-slate-700/60 {highlightedId === BACK_ID ? 'bg-slate-100 dark:bg-slate-700/60' : 'bg-transparent'}"
			onclick={back}
			onpointerenter={(event) => {
				if (event.pointerType === 'mouse') highlightedId = BACK_ID;
			}}
			aria-label="Back to {trail.length > 1 ? trail[trail.length - 2].label : 'menu'}"
		>
			<span class="flex w-4 shrink-0 items-center justify-center">
				<Icon name="lucide:chevron-left" class="w-4 h-4" />
			</span>
			<span class="flex-1 truncate">{parent.label}</span>
		</button>
		<div class="my-1 h-px bg-slate-200 dark:bg-slate-700" role="separator"></div>
	{/if}
	{#each visible as entry, index (('id' in entry ? entry.id : `${entry.type}-${index}`))}
		{#if entry.type === 'separator'}
			<div class="my-1 h-px bg-slate-200 dark:bg-slate-700" role="separator"></div>
		{:else if entry.type === 'label'}
			<div class="px-3 pt-1.5 pb-1 text-2xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
				{entry.label}
			</div>
		{:else}
			{@const item = entry}
			<button
				type="button"
				data-item-id={item.id}
				role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
				aria-haspopup={item.children ? 'menu' : undefined}
				aria-checked={item.checked === undefined ? undefined : item.checked}
				disabled={item.disabled}
				tabindex="-1"
				class="flex items-center gap-2.5 w-full text-left px-3 {rowClass} border-none cursor-pointer outline-none transition-colors duration-100 disabled:opacity-40 disabled:cursor-not-allowed
					{item.danger
					? 'text-red-600 dark:text-red-400 hover:bg-red-500/10 focus-visible:bg-red-500/10'
					: 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700/60 focus-visible:bg-slate-100 dark:focus-visible:bg-slate-700/60'}
					{highlightedId === item.id ? (item.danger ? 'bg-red-500/10' : 'bg-slate-100 dark:bg-slate-700/60') : 'bg-transparent'}"
				onclick={() => choose(item)}
				onpointerenter={(event) => {
					if (event.pointerType === 'mouse') highlightedId = item.id;
				}}
			>
				<span class="flex w-4 shrink-0 items-center justify-center">
					{#if item.icon}
						<Icon name={item.icon} class="w-4 h-4" />
					{/if}
				</span>
				<span class="flex-1 truncate">{item.label}</span>
				{#if item.hint}
					<span class="max-w-[45%] truncate font-mono text-2xs text-slate-400 dark:text-slate-500">{item.hint}</span>
				{/if}
				{#if item.checked}
					<Icon name="lucide:check" class="w-4 h-4 shrink-0 text-violet-600 dark:text-violet-400" />
				{/if}
				{#if item.children}
					<Icon name="lucide:chevron-right" class="w-4 h-4 shrink-0 text-slate-400" />
				{/if}
			</button>
		{/if}
	{/each}
{/snippet}

{#if asSheet}
	<!-- |global: these sit one block below the caller's {#if}, and a local
	     transition would never play. -->
	<div
		use:portal
		class="fixed inset-0 z-[10001] bg-black/40"
		transition:fade|global={{ duration: chosen ? 0 : 180, easing: cubicOut }}
		aria-hidden="true"
	></div>
	<div
		bind:this={menuElement}
		use:portal
		class="fixed inset-x-0 bottom-0 z-[10002] max-h-[75dvh] overflow-y-auto rounded-t-2xl bg-white dark:bg-slate-800 border-t border-slate-200 dark:border-slate-700 shadow-2xl pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-[15px] outline-none"
		role="menu"
		aria-label={title ?? 'Menu'}
		tabindex="-1"
		onkeydown={handleKeydown}
		transition:fly|global={{ y: 320, duration: chosen ? 0 : 240, easing: cubicOut, opacity: 1 }}
	>
		<div class="mx-auto mb-2 h-1 w-10 rounded-full bg-slate-300 dark:bg-slate-600" aria-hidden="true"></div>
		{#if title}
			<div class="px-4 pb-2 text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">{title}</div>
		{/if}
		{@render entries('py-3 min-h-12')}
	</div>
{:else}
	<div
		bind:this={menuElement}
		use:portal
		class="fixed z-[10001] min-w-48 py-1 overflow-y-auto bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-xl shadow-slate-900/15 dark:shadow-black/40 text-sm outline-none"
		style:left="{placement?.left ?? x}px"
		style:top="{placement?.top ?? y}px"
		style:max-height={placement ? `${placement.maxHeight}px` : undefined}
		style:transform-origin={placement?.origin ?? 'left top'}
		style:visibility={placement ? 'visible' : 'hidden'}
		role="menu"
		aria-label={title ?? 'Menu'}
		tabindex="-1"
		onkeydown={handleKeydown}
		transition:scale|global={{ duration: chosen ? 0 : 140, easing: cubicOut, start: 0.95, opacity: 0 }}
	>
		{@render entries('py-1.5')}
	</div>
{/if}

<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { firstFocusable } from '$frontend/utils/overlay-layers';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import OverlaySurface, { type OverlayMode } from './OverlaySurface.svelte';
	import ViewHeader from './ViewHeader.svelte';
	import { setViewNav } from './view-nav';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
		/** One step back inside the view, for a phone's header and back button; closes when left out. */
		onBack?: () => void;
		/**
		 * Called once the opening transition has finished.
		 *
		 * For a modal whose contents are expensive to build — a graph, a database
		 * client — this is the difference between an animation and a freeze. The
		 * open is two hundred milliseconds of the main thread; anything heavy that
		 * mounts in the same flush competes with it directly, and the user sees the
		 * modal jump into place rather than scale into it. Defer the expensive part
		 * to this and the two stop fighting.
		 */
		onOpened?: () => void;
		title?: string;
		size?: 'sm' | 'md' | 'lg' | 'xl' | 'full';
		closable?: boolean;
		className?: string;
		/** Only the panel: the content brings its own header and layout, at the size of `frame`. */
		bare?: boolean;
		/**
		 * How much room a `bare` modal takes: `compact` for a menu beside a page
		 * (Settings), `narrow` for one list, `page` for a tool, `wide` for one with
		 * several columns. Every full view uses one of these, so they line up.
		 */
		frame?: 'compact' | 'narrow' | 'page' | 'wide';
		/**
		 * Cover the whole screen on a phone. Otherwise it is a sheet from the
		 * bottom, except for the `xl` and `full` sizes, which always need the room.
		 */
		mobileFullscreen?: boolean;
		ariaLabelledBy?: string;
		children?: import('svelte').Snippet;
		header?: import('svelte').Snippet;
		footer?: import('svelte').Snippet;
		contentRef?: HTMLElement;
	}

	let {
		isOpen = $bindable(),
		onClose,
		onBack,
		onOpened,
		title,
		size = 'md',
		closable = true,
		className = '',
		bare = false,
		frame,
		mobileFullscreen = false,
		ariaLabelledBy,
		children,
		header,
		footer,
		contentRef = $bindable()
	}: Props = $props();

	const uid = $props.id();
	const titleId = `modal-${uid}`;

	setViewNav({
		titleId,
		get closable() {
			return closable;
		},
		close: () => onClose(),
		back: () => (onBack ?? onClose)()
	});

	const mode = $derived<OverlayMode>(
		!viewport.isPhone ? 'dialog' : mobileFullscreen || size === 'xl' || size === 'full' ? 'fullscreen' : 'sheet'
	);

	let panel = $state<HTMLDivElement>();

	const FRAMES = {
		compact: 'max-w-225 h-[85dvh] max-h-175',
		narrow: 'max-w-3xl h-[85dvh] max-h-[60rem]',
		page: 'max-w-6xl h-[85dvh] max-h-[60rem]',
		wide: 'max-w-[90vw] h-[88dvh] max-h-[70rem]'
	};
	const PANEL = 'flex flex-col w-full rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden';
	const bareClass = $derived(frame ? `${PANEL} ${FRAMES[frame]} bg-white dark:bg-slate-900 ${className}` : className);

	/** Escape here cancels what is being typed, or belongs to the program in a terminal. */
	const TYPING = 'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([data-escape-closes]), textarea, select, [contenteditable="true"]';

	// Escape that nothing inside kept for itself, while this modal is on top
	function handleKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape' || !closable || event.defaultPrevented || event.isComposing) return;
		if (event.target instanceof Element && event.target.closest(TYPING)) return;
		onClose();
	}

	// Kept from the window: the workspace behind has shortcuts of its own.
	function handlePanelKeydown(event: KeyboardEvent) {
		event.stopPropagation();
		handleKeydown(event);
	}

	// Size classes mapping
	const sizeClasses = {
		sm: 'max-w-md',
		md: 'max-w-lg',
		lg: 'max-w-2xl',
		xl: 'max-w-4xl',
		full: 'max-w-[90vw]'
	};

	const surfaceClass = 'bg-white dark:bg-slate-900';
</script>

{#if isOpen}
	<OverlaySurface
		{mode}
		{onClose}
		{onBack}
		{closable}
		{onOpened}
		onKeydown={handleKeydown}
		onPanelKeydown={handlePanelKeydown}
		initialFocus={() => (viewport.isTouch ? panel : firstFocusable(panel))}
		labelledby={ariaLabelledBy ?? (title || bare ? titleId : undefined)}
		dialogClass={bare
			? bareClass
			: `${surfaceClass} rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xl w-full ${sizeClasses[size]} max-h-full overflow-hidden flex flex-col wrap-anywhere ${className}`}
		fullscreenClass={bare ? bareClass : `${surfaceClass} wrap-anywhere`}
		bind:panel
	>
		{#if bare}
			{@render children?.()}
		{:else}
			{#if mode === 'fullscreen' && title && !header}
				<ViewHeader {title} />
			{:else if header || title || closable}
				<!-- Pulling a sheet by its header works like pulling its handle. -->
				<div class="border-b border-slate-200 dark:border-slate-800 flex-shrink-0" data-sheet-handle>
					{#if header}
						{@render header()}
					{:else}
						<div class="flex items-center justify-between gap-2 {mode === 'dialog' ? 'px-6 py-4' : 'pl-4 pr-2 pb-2'}">
							{#if title}
								<h2 id={titleId} class="min-w-0 text-base md:text-lg font-bold text-slate-900 dark:text-slate-100">{title}</h2>
							{/if}
							{#if closable}
								<button
									type="button"
									class="flex items-center justify-center w-9 h-9 shrink-0 ml-auto rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-violet-500/10 transition-colors"
									onclick={onClose}
									title="Close"
									aria-label="Close"
								>
									<Icon name="lucide:x" class="w-5 h-5" />
								</button>
							{/if}
						</div>
					{/if}
				</div>
			{/if}

			<div bind:this={contentRef} class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 md:p-6">
				{@render children?.()}
			</div>

			{#if footer}
				<!-- On a phone the buttons share the width, each a full thumb high. -->
				<div data-sheet-footer class="flex items-center justify-end gap-2 md:gap-3 border-t border-slate-200 dark:border-slate-800 flex-shrink-0 {mode === 'dialog' ? 'px-6 py-4' : `relative z-10 ${surfaceClass} px-4 py-3 sheet-actions`}">
					{@render footer()}
				</div>
			{/if}
		{/if}
	</OverlaySurface>
{/if}

<script lang="ts">
	/**
	 * The bar over any editor: what is open, where the reader is among its
	 * changes, and what can be done. The Files editor, the Git diff, the chat's
	 * changes, a pull request's files and a remote file over SSH all use it, so
	 * moving between them never means relearning where a control lives.
	 *
	 * It lays itself out against its own width, not the window's, because an
	 * editor often sits in a panel far narrower than the screen. While the title
	 * and the controls fit side by side they share one row, and actions that do
	 * not fit wait in a "⋯" menu. When they do not, the controls move to a row
	 * of their own under the title — change controls at the start, actions at
	 * the end — and Close stays beside the title.
	 */
	import { BASE_FONT_SIZE } from '$frontend/utils/base-font-size';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import { rem } from '$frontend/utils/rem';
	import type { Snippet } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import ChangeToolbar from './ChangeToolbar.svelte';
	import OverflowActions from './OverflowActions.svelte';
	import { HEADER_ICON } from './header-styles';
	import { DIVIDER_WIDTH, folderOf, headerLayout } from './header-layout';
	import { ACTION_SLOT, type HeaderAction } from './header-actions';
	import type { ChangeControls, ChangeState } from './editor-changes';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		icon: IconName;
		title: string;
		/**
		 * Where the file lives. The line under the title shows its folder — the
		 * name is already the title — and the whole path on hover.
		 */
		path?: string;
		/** A fact after the folder, e.g. the file's size. */
		detail?: string;
		titleId?: string;
		/** The bar at the top of a compact screen already names the file: only the controls are left. */
		titleShown?: boolean;
		/** Before the icon, e.g. a back button on a phone. */
		leading?: Snippet;
		/** Small facts beside the controls: a turn, a status badge. */
		meta?: Snippet;
		/** The surface's own actions, after the change controls; the ones that do not fit go into "⋯". */
		actions?: HeaderAction[];
		changes?: { state: ChangeState; controls: ChangeControls; onHide?: () => void };
		/** Closes the view the editor fills: ✕ at the end, or on a phone the way back at the start. */
		onClose?: () => void;
	}

	const { icon, title, path, detail, titleId, titleShown = false, leading, meta, actions = [], changes, onClose: close }: Props = $props();

	// Where ViewHeader has them, so a file opens and closes like any other view.
	const onBack = $derived(viewport.isPhone ? close : undefined);
	const onClose = $derived(viewport.isPhone ? undefined : close);

	const subtitle = $derived.by(() => {
		// A file at the root still gets a line, so the header keeps its height
		// while the reader steps from one file to the next.
		const folder = path === undefined ? undefined : folderOf(path) || 'Root';
		return [folder, detail].filter(Boolean).join(' • ');
	});

	let width = $state(0);
	let leadingWidth = $state(0);
	let leadWidth = $state(0);

	// The layout counts in pixels at the base Font Size, so what was measured
	// is brought to that scale, and the bar splits its actions on it too.
	const scale = $derived(rem(1) / BASE_FONT_SIZE);
	const layout = $derived(
		titleShown
			? { stacked: false, room: Math.max(ACTION_SLOT, (width - leadWidth) / scale - (leadWidth > 0 ? DIVIDER_WIDTH : 0)) }
			: headerLayout({ width: width / scale, leadingWidth: leadingWidth / scale, leadWidth: leadWidth / scale, actions, hasClose: !!onClose })
	);

	const gridClass = $derived(
		layout.stacked
			? onClose ? 'grid-cols-[minmax(0,1fr)_auto]' : 'grid-cols-[minmax(0,1fr)]'
			: onClose ? 'grid-cols-[minmax(0,1fr)_auto_auto]' : 'grid-cols-[minmax(0,1fr)_auto]'
	);
</script>

<div class="flex-shrink-0 border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 {titleShown ? 'px-2 py-1' : onBack ? 'px-4 py-1.5' : 'px-4 py-2.5'}">
	<div class="grid items-center gap-x-2 gap-y-2 {gridClass}" bind:clientWidth={width}>
		{#if !titleShown}
			<div class="col-start-1 row-start-1 flex items-center gap-3 min-w-0">
				<div class="flex items-center shrink-0 -mr-1 empty:hidden" bind:clientWidth={leadingWidth}>
					{#if onBack}
						<button type="button" class="flex items-center justify-center w-10 h-10 -ml-3 bg-transparent border-none rounded-lg text-slate-500 cursor-pointer active:bg-violet-500/15" onclick={onBack} title="Back" aria-label="Back">
							<Icon name="lucide:chevron-left" class="w-6 h-6" />
						</button>
					{/if}
					{@render leading?.()}
				</div>
				<Icon name={icon} class="w-7 h-7 shrink-0" />
				<div class="min-w-0 flex-1">
					<h3 id={titleId} class="text-sm font-bold text-slate-900 dark:text-slate-100 truncate" title={title}>
						{title}
					</h3>
					{#if subtitle}
						<p class="text-xs text-slate-600 dark:text-slate-400 truncate mt-0.5" title={path ?? subtitle}>
							{subtitle}
						</p>
					{/if}
				</div>
			</div>
		{/if}

		<!-- One cluster: what is happening, then what can be done. -->
		<div
			class="flex items-center gap-1 min-w-0
				{layout.stacked
					? 'col-span-full row-start-2 -mx-4 px-4 pt-2 border-t border-slate-100 dark:border-slate-800'
					: titleShown ? 'col-span-full justify-between' : 'col-start-2 row-start-1 justify-end'}"
		>
			<div class="flex items-center gap-1 shrink-0 empty:hidden" bind:clientWidth={leadWidth}>
				{@render meta?.()}
				{#if changes}
					<ChangeToolbar state={changes.state} controls={changes.controls} onHide={changes.onHide} />
				{/if}
			</div>
			{#if actions.length > 0}
				{#if leadWidth > 0 && !layout.stacked && !titleShown}
					<span class="w-px h-5 mx-2 shrink-0 bg-slate-200 dark:bg-slate-700" aria-hidden="true"></span>
				{/if}
				<OverflowActions {actions} room={layout.room} class={layout.stacked ? 'ml-auto' : ''} />
			{/if}
		</div>

		{#if onClose}
			<button
				type="button"
				class="row-start-1 {layout.stacked ? 'col-start-2' : 'col-start-3'} flex shrink-0 p-2 text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-all duration-200"
				onclick={onClose}
				title="Close"
				aria-label="Close"
			>
				<Icon name="lucide:x" class={HEADER_ICON} />
			</button>
		{/if}
	</div>
</div>

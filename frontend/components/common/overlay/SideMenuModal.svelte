<!--
  A full view with a menu beside what was picked from it: Settings, the Library,
  the DB Client and the SSH Client. A phone has no room for both, so they are two
  pages there: the menu, then what was picked, with the way back in the header.

  Both pages stay mounted, so going back to the menu loses neither its search nor
  a running terminal.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import type { IconName } from '$shared/types/ui/icons';
	import Modal from './Modal.svelte';
	import ViewHeader from './ViewHeader.svelte';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
		onOpened?: () => void;
		frame: 'compact' | 'wide';
		title: string;
		icon: IconName;
		/** A phone is on the menu, not on what was picked. */
		menuOpen: boolean;
		/** The phone's title on the menu, when it is not the view's own. */
		menuTitle?: string;
		menuSubtitle?: string;
		/** The phone's title on what was picked. */
		pageTitle: string;
		pageSubtitle?: string;
		/** One step back inside the menu; false when it was at its first level, which closes the view. */
		onMenuBack?: () => boolean;
		/** Controls in the header, where there is room for them. */
		controls?: Snippet;
		menu: Snippet;
		children: Snippet;
	}

	let {
		isOpen,
		onClose,
		onOpened,
		frame,
		title,
		icon,
		menuOpen = $bindable(),
		menuTitle,
		menuSubtitle,
		pageTitle,
		pageSubtitle,
		onMenuBack,
		controls,
		menu,
		children: page
	}: Props = $props();

	const isPhone = $derived(viewport.isPhone);

	function back() {
		if (!menuOpen) menuOpen = true;
		else if (!onMenuBack?.()) onClose();
	}

	/** The menu gives way a little as the page slides over it, as in a phone's own apps. */
	const PAGE = 'absolute inset-0 transition-[transform,visibility] duration-300 ease-out motion-reduce:transition-none';
</script>

<Modal {isOpen} {onClose} {onOpened} onBack={isPhone ? back : undefined} bare mobileFullscreen {frame} className="bg-slate-50! dark:bg-slate-950!">
	{#snippet children()}
		<ViewHeader
			title={isPhone ? (menuOpen ? (menuTitle ?? title) : pageTitle) : title}
			subtitle={isPhone ? (menuOpen ? menuSubtitle : pageSubtitle) : undefined}
			{icon}
			children={isPhone ? undefined : controls}
		/>

		<!-- Clipped, not hidden: a field or tab that asks to be scrolled to would pull the waiting page in. -->
		<div class="relative flex flex-1 min-h-0 overflow-clip">
			<aside
				class="flex flex-col min-h-0 bg-white dark:bg-slate-900
					{isPhone
					? `${PAGE} ${menuOpen ? '' : '-translate-x-1/4 invisible'}`
					: 'w-72 shrink-0 border-r border-slate-200 dark:border-slate-800'}"
				inert={isPhone && !menuOpen}
			>
				{@render menu()}
			</aside>

			<main
				class="flex flex-col min-w-0 min-h-0 bg-slate-50 dark:bg-slate-950
					{isPhone ? `${PAGE} z-10 ${menuOpen ? 'translate-x-full invisible' : ''}` : 'flex-1'}"
				inert={isPhone && menuOpen}
			>
				{@render page()}
			</main>
		</div>
	{/snippet}
</Modal>

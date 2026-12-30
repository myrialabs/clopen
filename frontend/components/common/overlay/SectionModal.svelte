<!--
  A full view with a menu of sections beside the section that is open: Settings
  and the Library. On a phone the menu slides over the section.
-->
<script lang="ts" module>
	import type { IconName } from '$shared/types/ui/icons';

	export interface ModalSection<T extends string = string> {
		id: T;
		label: string;
		icon: IconName;
		description: string;
		/** Extra words the search matches this section on. */
		keywords?: string[];
	}
</script>

<script lang="ts" generics="T extends string, E extends string = never">
	import type { Snippet } from 'svelte';
	import { fly } from 'svelte/transition';
	import { tick } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import SearchField from '$frontend/components/common/form/SearchField.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import { ensureRowVisible } from '$frontend/utils/explorer-nav';
	import Modal from './Modal.svelte';

	interface SectionGroup<S extends string> {
		id: string;
		label?: string;
		sections: ModalSection<S>[];
	}

	interface Props {
		isOpen: boolean;
		onClose: () => void;
		title: string;
		groups: SectionGroup<T>[];
		active: T;
		onSelect: (id: T) => void;
		/** Sections of another view, offered only while searching. */
		elsewhere?: { label: string; sections: ModalSection<E>[]; onSelect: (id: E) => void };
		children: Snippet<[T]>;
	}

	const { isOpen, onClose, title, groups, active, onSelect, elsewhere, children: content }: Props = $props();

	const titleId = $props.id();
	let menuOpen = $state(false);
	let query = $state('');
	let searchInput = $state<HTMLInputElement>();
	let nav = $state<HTMLElement>();
	let opened = $state(false);

	const isPhone = $derived(viewport.isPhone);
	const current = $derived(groups.flatMap((group) => group.sections).find((section) => section.id === active));
	const needle = $derived(query.trim().toLowerCase());
	const matches = (section: ModalSection) =>
		[section.label, section.description, ...(section.keywords ?? [])].some((text) => text.toLowerCase().includes(needle));
	const shownGroups = $derived(
		groups.map((group) => ({ ...group, sections: needle ? group.sections.filter(matches) : group.sections })).filter((group) => group.sections.length > 0)
	);
	const shownElsewhere = $derived(needle && elsewhere ? elsewhere.sections.filter(matches) : []);

	function select(id: T) {
		menuOpen = false;
		onSelect(id);
	}

	// Modal focuses the first control, the close button; this runs just after it.
	$effect(() => {
		if (!isOpen) {
			menuOpen = false;
			query = '';
			opened = false;
			return;
		}
		if (viewport.isTouch || isPhone) return;
		const timer = setTimeout(() => searchInput?.focus(), 60);
		return () => clearTimeout(timer);
	});

	// Deep links can open a section far down the sidebar; reveal its button
	// without scrolling any ancestor. Wait for the dialog's scale-in to finish,
	// since rects measured mid-transform would under-scroll.
	$effect(() => {
		if (!isOpen || !opened || !nav) return;
		const sectionId = active;
		if (!shownGroups.some((group) => group.sections.some((section) => section.id === sectionId))) return;
		void tick().then(() => {
			const item = nav?.querySelector<HTMLElement>('[aria-current="page"]');
			if (nav && item) ensureRowVisible(nav, item, 8);
		});
	});

	const headerButton =
		'flex items-center justify-center w-9 h-9 pointer-coarse:w-10 pointer-coarse:h-10 shrink-0 bg-transparent border-none rounded-lg text-slate-500 cursor-pointer transition-colors hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100';
</script>

{#snippet closeButton()}
	<button type="button" class={headerButton} onclick={onClose} title="Close" aria-label="Close {title.toLowerCase()}">
		<Icon name="lucide:x" class="w-5 h-5" />
	</button>
{/snippet}

{#snippet sectionButton(section: ModalSection, isActive: boolean, onclick: () => void)}
	<button
		type="button"
		class="flex items-start gap-3 w-full py-2.5 px-3.5 mb-0.5 border-none rounded-lg text-sm text-left cursor-pointer transition-colors hover:bg-violet-500/10
			{isActive ? 'bg-violet-500/10 dark:bg-violet-500/20 text-slate-900 dark:text-slate-100' : 'bg-transparent text-slate-500 dark:text-slate-400'}"
		aria-current={isActive ? 'page' : undefined}
		{onclick}
	>
		<Icon name={section.icon} class="w-5 h-5 shrink-0 mt-0.5 {isActive ? 'text-violet-600 dark:text-violet-400' : ''}" />
		<span class="flex flex-col gap-0.5 min-w-0">
			<span class="font-semibold">{section.label}</span>
			<span class="text-xs leading-tight {isActive ? 'text-violet-600 dark:text-violet-400' : 'text-slate-600 dark:text-slate-500'}">{section.description}</span>
		</span>
	</button>
{/snippet}

<Modal {isOpen} {onClose} bare mobileFullscreen ariaLabelledBy={titleId} frame="compact" className="bg-slate-50! dark:bg-slate-950!" onOpened={() => (opened = true)}>
	{#snippet children()}
		{#if isPhone}
			<header class="flex items-center justify-between py-2 px-3 bg-slate-100 dark:bg-slate-900/95 border-b border-slate-200 dark:border-slate-800">
				<button type="button" class={headerButton} onclick={() => (menuOpen = !menuOpen)} title="{title} menu" aria-label="{title} menu" aria-expanded={menuOpen}>
					<Icon name={menuOpen ? 'lucide:arrow-left' : 'lucide:menu'} class="w-5 h-5" />
				</button>
				<h2 id={titleId} class="flex items-center gap-2 min-w-0 m-0 text-base font-semibold text-slate-900 dark:text-slate-100">
					{#if current && !menuOpen}<Icon name={current.icon} class="w-5 h-5 shrink-0" />{/if}
					<span class="truncate">{menuOpen ? title : (current?.label ?? title)}</span>
				</h2>
				{@render closeButton()}
			</header>
		{/if}

		<div class="relative flex flex-1 min-h-0 overflow-hidden">
			<aside
				class="flex flex-col shrink-0 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800
					{isPhone ? `absolute inset-y-0 left-0 z-10 w-70 max-w-[85%] transition-transform duration-250 ease-out ${menuOpen ? 'shadow-xl' : '-translate-x-full'}` : 'w-65'}"
				inert={isPhone && !menuOpen}
			>
				{#if !isPhone}
					<header class="flex items-center justify-between py-3 pl-6.5 pr-4 border-b border-slate-200 dark:border-slate-800">
						<h2 id={titleId} class="m-0 text-lg font-bold text-slate-900 dark:text-slate-100">{title}</h2>
						{@render closeButton()}
					</header>
				{/if}

				<div class="p-3 pb-0">
					<SearchField bind:value={query} bind:input={searchInput} placeholder="Search {title.toLowerCase()}" />
				</div>

				<nav bind:this={nav} class="flex-1 overflow-y-auto p-3" aria-label="{title} sections">
					{#each shownGroups as group (group.id)}
						<div class="mb-2">
							{#if group.label}
								<h3 class="px-3.5 pt-2.5 pb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">{group.label}</h3>
							{/if}
							{#each group.sections as section (section.id)}
								{@render sectionButton(section, section.id === active, () => select(section.id))}
							{/each}
						</div>
					{/each}
					{#if elsewhere && shownElsewhere.length > 0}
						<h3 class="px-3.5 pt-2.5 pb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">{elsewhere.label}</h3>
						{#each shownElsewhere as section (section.id)}
							{@render sectionButton(section, false, () => elsewhere.onSelect(section.id))}
						{/each}
					{:else if shownGroups.length === 0}
						<p class="px-3.5 py-3 text-sm text-slate-500">Nothing matches "{query}"</p>
					{/if}
				</nav>
			</aside>

			{#if isPhone && menuOpen}
				<button type="button" class="absolute inset-0 z-5 p-0 bg-black/40 border-none cursor-default" onclick={() => (menuOpen = false)} aria-label="Close menu"></button>
			{/if}

			<main class="flex-1 min-w-0 overflow-y-auto p-4 md:p-5">
				{#key active}
					<div in:fly={{ x: 20, duration: 200 }}>
						{@render content(active)}
					</div>
				{/key}
			</main>
		</div>
	{/snippet}
</Modal>

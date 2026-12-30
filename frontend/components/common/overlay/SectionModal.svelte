<!--
  A full view with a menu of sections beside the section that is open: Settings
  and the Library. A phone shows the menu first, then the section.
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
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import SearchField from '$frontend/components/common/form/SearchField.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import SideMenuModal from './SideMenuModal.svelte';

	interface SectionGroup<S extends string> {
		id: string;
		label?: string;
		sections: ModalSection<S>[];
	}

	interface Props {
		isOpen: boolean;
		onClose: () => void;
		title: string;
		icon: IconName;
		/** A phone is on the menu, not on a section. */
		menuOpen: boolean;
		groups: SectionGroup<T>[];
		active: T;
		onSelect: (id: T) => void;
		/** Sections of another view, offered only while searching. */
		elsewhere?: { label: string; sections: ModalSection<E>[]; onSelect: (id: E) => void };
		children: Snippet<[T]>;
	}

	let { isOpen, onClose, title, icon, menuOpen = $bindable(), groups, active, onSelect, elsewhere, children: content }: Props = $props();

	let query = $state('');
	let searchInput = $state<HTMLInputElement>();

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
			query = '';
			return;
		}
		if (viewport.isTouch || isPhone) return;
		const timer = setTimeout(() => searchInput?.focus(), 60);
		return () => clearTimeout(timer);
	});
</script>

{#snippet sectionButton(section: ModalSection, isActive: boolean, onclick: () => void)}
	<button
		type="button"
		class="flex items-start gap-3 w-full py-2.5 px-3.5 mb-0.5 border-none rounded-lg text-sm text-left cursor-pointer transition-colors hover:bg-violet-500/10
			{isActive ? 'bg-violet-500/10 dark:bg-violet-500/20 text-slate-900 dark:text-slate-100' : `bg-transparent ${isPhone ? 'text-slate-900 dark:text-slate-100' : 'text-slate-500 dark:text-slate-400'}`}"
		aria-current={isActive ? 'page' : undefined}
		{onclick}
	>
		<Icon name={section.icon} class="w-5 h-5 shrink-0 mt-0.5 {isActive || isPhone ? 'text-violet-600 dark:text-violet-400' : ''}" />
		<span class="flex flex-col gap-0.5 min-w-0">
			<span class="font-semibold">{section.label}</span>
			<span class="text-xs leading-tight {isActive ? 'text-violet-600 dark:text-violet-400' : 'text-slate-500'}">{section.description}</span>
		</span>
		{#if isPhone}<Icon name="lucide:chevron-right" class="w-4 h-4 ml-auto self-center shrink-0 text-slate-400 dark:text-slate-600" />{/if}
	</button>
{/snippet}

<SideMenuModal {isOpen} {onClose} frame="compact" {title} {icon} bind:menuOpen pageTitle={current?.label ?? title}>
	{#snippet menu()}
		<div class="p-3 pb-0">
			<SearchField bind:value={query} bind:input={searchInput} placeholder="Search {title.toLowerCase()}" />
		</div>

		<nav class="flex-1 overflow-y-auto p-3" aria-label="{title} sections">
			{#each shownGroups as group (group.id)}
				<div class="mb-2">
					{#if group.label}
						<h3 class="px-3.5 pt-2.5 pb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">{group.label}</h3>
					{/if}
					{#each group.sections as section (section.id)}
						{@render sectionButton(section, section.id === active && !isPhone, () => select(section.id))}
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
	{/snippet}

	<div class="flex-1 overflow-y-auto p-4 md:p-5">
		{#key active}
			<div in:fly={{ x: isPhone ? 0 : 20, duration: isPhone ? 0 : 200 }}>
				{@render content(active)}
			</div>
		{/key}
	</div>
</SideMenuModal>

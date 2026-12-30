<!--
  The one bar at the top of a compact screen: which project, what is on the
  screen, what can be done with it, and "⋯" for everything else. It takes the
  place of a row for the project and another for the panel.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import MenuSurface from '$frontend/components/common/overlay/MenuSurface.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { activeContextName, isInWorktree } from '$frontend/stores/features/worktrees.svelte';
	import { openCommandPalette } from '$frontend/stores/ui/command-palette.svelte';
	import { openLibrary } from '$frontend/stores/ui/library-modal.svelte';
	import { openProjectsSheet } from '$frontend/stores/ui/quick-panels.svelte';
	import { openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
	import { clickOutside } from '$frontend/utils/click-outside';
	import ProjectAvatar from './ProjectAvatar.svelte';
	import MenuTiles, { type MenuTile } from './MenuTiles.svelte';
	import ToolsGrid from './ToolsGrid.svelte';
	import { toolsActive } from './tools';

	interface Props {
		title: string;
		/** The line under the title; the project when left out. */
		subtitle?: string;
		/** What tapping the title opens; without it, the projects. */
		onTitle?: () => void;
		titleLabel?: string;
		/** One level into a panel (an open file, a diff): the way back takes the project's place. */
		onBack?: () => void;
		actions: Snippet;
		/** The panel's less used actions, first under "⋯". */
		menu?: MenuTile[];
	}

	const { title, subtitle, onTitle, titleLabel, onBack, actions, menu = [] }: Props = $props();

	const project = $derived(projectState.currentProject);

	let showMore = $state(false);

	/** Close the menu, then act: what opens next must not open inside it. */
	function pick(action: () => void) {
		showMore = false;
		action();
	}

	const mainTiles = $derived<MenuTile[]>([
		{ label: 'Library', icon: 'lucide:library', run: () => pick(() => openLibrary()) },
		{ label: 'Settings', icon: 'lucide:settings', run: () => pick(() => openSettingsModal()) }
	]);

	const barButton =
		'relative flex items-center justify-center w-10 h-10 shrink-0 bg-transparent border-none rounded-full text-slate-600 dark:text-slate-300 cursor-pointer transition-colors active:bg-violet-500/15';
</script>

<header class="@container relative z-30 shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
	<div class="flex items-center h-13 px-2">
		{#if onBack}
			<button type="button" class={barButton} onclick={onBack} aria-label="Back" title="Back">
				<Icon name="lucide:chevron-left" class="w-6 h-6" />
			</button>
		{:else}
			<!-- A button of its own, and drawn as one: beside a title that opens the chats, a bare tile reads as decoration. -->
			<button
				type="button"
				class="flex items-center gap-1 h-10 pl-1 pr-1.5 mr-0.5 shrink-0 bg-slate-500/10 dark:bg-slate-400/10 border-none rounded-xl text-slate-600 dark:text-slate-300 cursor-pointer transition-colors active:bg-violet-500/20"
				onclick={openProjectsSheet}
				aria-label="Project: {project?.name ?? 'none'}"
				aria-haspopup="dialog"
				title="Projects"
			>
				{#if project}
					<ProjectAvatar {project} class="w-8 h-8 rounded-lg text-sm" />
				{:else}
					<Icon name="lucide:folder-open" class="w-5 h-5 m-1.5" />
				{/if}
				<Icon name="lucide:chevron-down" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
			</button>
		{/if}

		<button
			type="button"
			class="flex items-center gap-1.5 flex-1 min-w-0 h-11 px-1.5 bg-transparent border-none rounded-lg text-left cursor-pointer transition-colors active:bg-violet-500/10"
			onclick={onTitle ?? openProjectsSheet}
			aria-label={titleLabel ?? `${title}, project ${project?.name ?? 'none'}`}
			aria-haspopup="dialog"
		>
			<span class="flex flex-col min-w-0">
				<span class="truncate text-base leading-tight font-semibold text-slate-900 dark:text-slate-100">{title}</span>
				<span class="flex items-center gap-1 min-w-0 text-xs leading-tight text-slate-500 dark:text-slate-400">
					<span class="truncate">{subtitle ?? project?.name ?? 'No project'}</span>
					{#if isInWorktree() && !subtitle}
						<span class="flex items-center gap-0.5 min-w-0 font-medium text-amber-600 dark:text-amber-400">
							<Icon name="lucide:git-fork" class="w-3 h-3 shrink-0" />
							<span class="truncate">{activeContextName()}</span>
						</span>
					{/if}
				</span>
			</span>
			<!-- Beside both lines, level with the arrow of the project button. -->
			{#if onTitle}<Icon name="lucide:chevron-down" class="w-3.5 h-3.5 shrink-0 text-slate-400" />{/if}
		</button>

		<div class="flex items-center shrink-0">{@render actions()}</div>

		<div class="relative shrink-0" use:clickOutside={() => (showMore = false)}>
			<button
				type="button"
				class="{barButton} {showMore ? 'bg-violet-500/15' : ''}"
				onclick={() => (showMore = !showMore)}
				aria-label="More"
				aria-haspopup="menu"
				aria-expanded={showMore}
				title="More"
			>
				<Icon name="lucide:ellipsis" class="w-5 h-5" />
				{#if toolsActive()}
					<span class="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-green-500 border border-white dark:border-slate-900"></span>
				{/if}
			</button>
			{#if showMore}
				<MenuSurface width="w-96" label="More" onClose={() => (showMore = false)}>
					<!-- One gutter, one kind of tile: every group lines up with the search above it. -->
					<div class="flex flex-col gap-4 pt-1 pb-3">
						<div class="px-3">
							<button
								type="button"
								class="flex items-center gap-2.5 w-full h-11 px-3.5 bg-slate-500/8 dark:bg-slate-400/10 border-none rounded-xl text-left text-sm text-slate-500 dark:text-slate-400 cursor-pointer transition-colors active:bg-violet-500/20"
								onclick={() => pick(openCommandPalette)}
							>
								<Icon name="lucide:search" class="w-4.5 h-4.5 shrink-0" />
								<span class="truncate">Search projects, files, chats…</span>
							</button>
						</div>
						{#if menu.length > 0}
							<MenuTiles name="This chat" columns={2} tiles={menu.map((item) => ({ ...item, run: () => pick(item.run) }))} />
						{/if}
						<MenuTiles name="Clopen" columns={2} tiles={mainTiles} />
						<ToolsGrid onPick={() => (showMore = false)} />
					</div>
				</MenuSurface>
			{/if}
		</div>
	</div>
</header>

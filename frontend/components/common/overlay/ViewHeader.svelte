<!--
  The bar at the top of every full view: Settings, the DB Client, Notes, a file's
  history. A desktop closes it on the right. A phone goes back on the left, one
  step at a time like the pages of an app, and the last step leaves the view.

  Used inside a Modal, which knows how to close and what "back" means there.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import type { IconName } from '$shared/types/ui/icons';
	import { getViewNav } from './view-nav';

	interface Props {
		title: string;
		/** The line under the title: where this is, or what it holds. */
		subtitle?: string;
		icon?: IconName;
		/** The controls beside it say what this is; the title is only read aloud. */
		titleHidden?: boolean;
		/** Controls that belong to the whole view, after the title. */
		children?: Snippet;
		/** Buttons at the end of the bar. */
		actions?: Snippet;
	}

	const { title, subtitle, icon, titleHidden = false, children, actions }: Props = $props();

	const nav = getViewNav();
	const isPhone = $derived(viewport.isPhone);

	const barButton =
		'flex items-center justify-center w-9 h-9 pointer-coarse:w-10 pointer-coarse:h-10 shrink-0 bg-transparent border-none rounded-lg text-slate-500 cursor-pointer transition-colors hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100';
</script>

<header class="flex items-center gap-2 h-13 shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 {isPhone ? `pr-2 ${nav.closable ? 'pl-1' : 'pl-4'}` : 'pl-4 pr-2'}">
	{#if isPhone && nav.closable}
		<button type="button" class="{barButton} -mr-1" onclick={() => nav.back()} title="Back" aria-label="Back">
			<Icon name="lucide:chevron-left" class="w-6 h-6" />
		</button>
	{/if}

	<div class={titleHidden ? 'sr-only' : `flex items-center gap-2.5 min-w-0 ${children ? 'shrink-0 max-w-1/2' : 'flex-1'}`}>
		{#if icon && !isPhone}<Icon name={icon} class="w-4.5 h-4.5 shrink-0 text-violet-600 dark:text-violet-400" />{/if}
		<div class="min-w-0">
			<h2 id={nav.titleId} class="m-0 truncate text-base leading-tight font-semibold text-slate-900 dark:text-slate-100" title={title}>{title}</h2>
			{#if subtitle}
				<p class="m-0 truncate text-xs leading-tight text-slate-500 dark:text-slate-400" title={subtitle}>{subtitle}</p>
			{/if}
		</div>
	</div>

	{#if children}<div class="flex items-center gap-2 flex-1 min-w-0 {titleHidden ? '' : 'ml-2'}">{@render children()}</div>{/if}
	{#if actions}<div class="flex items-center gap-1 shrink-0">{@render actions()}</div>{/if}

	{#if !isPhone && nav.closable}
		<button type="button" class={barButton} onclick={() => nav.close()} title="Close" aria-label="Close">
			<Icon name="lucide:x" class="w-5 h-5" />
		</button>
	{/if}
</header>

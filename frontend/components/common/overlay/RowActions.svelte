<!--
  A row's actions (Git panel, DB Client), sized to the panel rather than to a hover.

  Hover is no use on a touchscreen, and a row whose buttons only exist under
  the pointer behaves one way on a laptop and another on a phone. So what is
  shown depends on the width of the panel (the nearest `@container`):

  - wide: every action as a button, as before;
  - narrow: the row's primary action, plus ⋯ for the rest.

  ⋯ opens what the row is not already showing as a button — the hidden ones
  and the `menuOnly` ones. A right-click or long-press on the row opens the
  full list, as a context menu does everywhere else.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { openRowMenu, tidyRowEntries, type RowAction, type RowActionEntry, type RowActionTone } from '$frontend/stores/ui/row-menu.svelte';

	interface Props {
		/** Separators and headings only shape the menu; they never become buttons. */
		actions: RowActionEntry[];
		/** Heading of the menu — what the row is (a file name, a branch). */
		title: string;
	}

	const { actions, title }: Props = $props();

	const TONES: Record<RowActionTone, string> = {
		violet: 'hover:bg-violet-500/10 hover:text-violet-500',
		emerald: 'hover:bg-emerald-500/10 hover:text-emerald-500',
		red: 'hover:bg-red-500/10 hover:text-red-500',
		blue: 'hover:bg-blue-500/10 hover:text-blue-500',
		orange: 'hover:bg-orange-500/10 hover:text-orange-500',
		amber: 'hover:bg-amber-500/10 hover:text-amber-500'
	};

	const pinned = (action: RowAction) => action.primary || action.busy;
	const items = $derived(actions.filter((entry): entry is RowAction => 'id' in entry));
	const buttons = $derived(items.filter((action) => !action.menuOnly));
	// ⋯ is needed when narrow if anything collapsed into it, and when wide only
	// if something lives nowhere else.
	const overflowNarrow = $derived(items.some((action) => action.menuOnly || !pinned(action)));
	const overflowWide = $derived(items.some((action) => action.menuOnly));

	let container = $state<HTMLDivElement>();

	function openMenu(event: MouseEvent) {
		event.stopPropagation();
		// Which buttons are on screen is decided by a container query, so ask
		// the layout rather than repeat the breakpoint here.
		const shown = new Set(
			Array.from(container?.querySelectorAll<HTMLElement>('[data-action-id]') ?? [])
				.filter((element) => element.getClientRects().length > 0)
				.map((element) => element.dataset.actionId)
		);
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		openRowMenu(
			tidyRowEntries(actions.filter((entry) => !('id' in entry) || !shown.has(entry.id))),
			title,
			rect.left,
			rect.bottom + 4
		);
	}

	function stop(event: Event) {
		// The row is a button of its own; Enter on an action must not open it too.
		event.stopPropagation();
	}
</script>

{#snippet spinner(action: RowAction)}
	<div class="flex items-center justify-center w-6 h-6 rounded-md text-slate-400" data-action-id={action.id} title={action.title ?? action.label}>
		<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
	</div>
{/snippet}

<div bind:this={container} class="flex items-center gap-0.5 pointer-coarse:gap-1.5 shrink-0">
	{#each buttons as action (action.id)}
		{#if action.busy}
			{@render spinner(action)}
		{:else}
			<button
				type="button"
				data-action-id={action.id}
				class="relative items-center justify-center w-6 h-6 rounded-md text-slate-400 transition-colors bg-transparent border-none cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed pointer-coarse:after:absolute pointer-coarse:after:-inset-1 {TONES[action.tone ?? 'violet']} {pinned(action) ? 'flex' : 'hidden @[26rem]:flex'}"
				onclick={(event) => { stop(event); action.run(); }}
				onkeydown={stop}
				title={action.title ?? action.label}
				aria-label={action.label}
				disabled={action.disabled}
			>
				<Icon name={action.icon} class="w-3.5 h-3.5 {action.iconClass ?? ''}" />
			</button>
		{/if}
	{/each}
	{#if overflowNarrow || overflowWide}
		<button
			type="button"
			class="relative items-center justify-center w-6 h-6 rounded-md text-slate-400 hover:bg-slate-500/10 hover:text-slate-600 dark:hover:text-slate-200 transition-colors bg-transparent border-none cursor-pointer pointer-coarse:after:absolute pointer-coarse:after:-inset-1 {overflowNarrow ? 'flex' : 'hidden'} {overflowWide ? '@[26rem]:flex' : '@[26rem]:hidden'}"
			onclick={openMenu}
			onkeydown={stop}
			title="More actions"
			aria-label="More actions for {title}"
			aria-haspopup="menu"
		>
			<Icon name="lucide:ellipsis" class="w-3.5 h-3.5" />
		</button>
	{/if}
</div>

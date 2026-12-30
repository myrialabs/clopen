<!--
  A picker hung off the button that opens it: models, accounts, profiles,
  running tasks. Beside the button on a wide screen (see `anchoredPopover`),
  a bottom sheet on a phone, like every other menu.
-->
<script lang="ts">
	import { rem } from '$frontend/utils/rem';
	import { scale } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import { portal } from '$frontend/utils/portal';
	import { anchoredPopover } from '$frontend/utils/anchored-popover';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import OverlaySurface from './OverlaySurface.svelte';

	interface Props {
		anchor: HTMLElement | null | undefined;
		onClose: () => void;
		/** Accessible name of the picker. */
		label: string;
		/** Width utilities; a sheet is always as wide as the phone. */
		width?: string;
		/** In rem. */
		maxHeight?: number;
		gap?: number;
		align?: 'start' | 'end';
		children: import('svelte').Snippet;
	}

	const { anchor, onClose, label, width = 'min-w-48', maxHeight, gap, align, children }: Props = $props();
</script>

{#if viewport.isPhone}
	<OverlaySurface mode="sheet" level="menu" {onClose} onKeydown={(event) => event.key === 'Escape' && onClose()} {label}>
		<div class="sheet-menu flex flex-col min-h-0">
			{@render children()}
		</div>
	</OverlaySurface>
{:else}
	<div use:portal class="fixed inset-0 z-9998" onclick={onClose} aria-hidden="true"></div>
	<div
		use:portal
		use:anchoredPopover={{ anchor, onClose, maxHeight: maxHeight === undefined ? undefined : rem(maxHeight), gap, align }}
		class="fixed z-9999 flex flex-col {width} max-w-[calc(100vw-1rem)] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-xl overflow-hidden"
		role="dialog"
		aria-label={label}
		transition:scale|global={{ duration: 130, easing: cubicOut, start: 0.95, opacity: 0 }}
	>
		{@render children()}
	</div>
{/if}

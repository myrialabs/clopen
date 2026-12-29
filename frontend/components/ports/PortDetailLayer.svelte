<!--
	Ports — how the details for a row appear.

	Alongside the table on a wide screen, over it from below on a narrow one.
	Both entry points render this rather than deciding for themselves, so a row
	behaves the same wherever it was tapped.

	`|global` on the transitions is what makes them run: a transition is local by
	default and only plays when its own block is created, and these sit inside a
	block an ancestor creates.
-->
<script lang="ts">
	import { rem } from '$frontend/utils/rem';
	import { fly } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import OverlaySurface from '$frontend/components/common/overlay/OverlaySurface.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import PortDetail from './main/PortDetail.svelte';
	import type { PortEntry } from '$shared/types/ports';

	interface Props {
		entry: PortEntry;
		onClose: () => void;
	}

	const { entry, onClose }: Props = $props();

	/** The side panel's own width, so it slides exactly its own length. */
	const PANEL_WIDTH = $derived(rem(24.5));

	/**
	 * The panel claims its width over the same time it slides in, so the table
	 * beside it gives way in step. Left to flex alone the table snaps to its
	 * narrow size on the first frame and the panel slides onto a bare strip.
	 */
	const claimWidth = (_node: Element) => ({
		duration: 240,
		easing: cubicOut,
		css: (t: number) => `width: ${PANEL_WIDTH * t}px`
	});
</script>

{#if viewport.isPhone}
	<OverlaySurface mode="sheet" level="menu" {onClose} onKeydown={(event) => event.key === 'Escape' && onClose()} label="Details">
		<PortDetail sheet {entry} {onClose} />
	</OverlaySurface>
{:else}
	<!-- Two elements, one motion: the outer takes the width away from the table
	     while it clips, the inner slides its own length inside it. The inner is
	     pinned to the right rather than laid out in flow so the clip always eats
	     the left side, which is what keeps the panel's border against the table
	     instead of sliding a gap in front of it. -->
	<div
		class="relative shrink-0 flex overflow-hidden"
		style:width="{PANEL_WIDTH}px"
		transition:claimWidth|global
	>
		<div
			class="absolute inset-y-0 right-0 flex"
			style:width="{PANEL_WIDTH}px"
			transition:fly|global={{ x: PANEL_WIDTH, duration: 240, easing: cubicOut, opacity: 1 }}
		>
			<PortDetail {entry} {onClose} />
		</div>
	</div>
{/if}

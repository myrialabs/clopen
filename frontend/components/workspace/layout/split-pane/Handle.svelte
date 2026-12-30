<script lang="ts">
	import type { SplitDirection } from '$frontend/stores/ui/workspace.svelte';
	import { setSplitRatio } from '$frontend/stores/ui/workspace.svelte';
	import ResizeHandle from '../ResizeHandle.svelte';

	interface Props {
		direction: SplitDirection;
		path: number[];
		currentRatio: number;
		/** The split's size along its direction, in pixels. */
		size: () => number;
	}

	const { direction, path, currentRatio, size }: Props = $props();

	let startRatio = 0;
	let startSize = 0;

	function start() {
		startRatio = currentRatio;
		startSize = size();
	}

	function move(distance: number) {
		if (startSize <= 0) return;
		setSplitRatio(path, Math.max(10, Math.min(90, startRatio + (distance / startSize) * 100)));
	}
</script>

<ResizeHandle axis={direction === 'horizontal' ? 'y' : 'x'} label="Resize panels" onStart={start} onMove={move} />

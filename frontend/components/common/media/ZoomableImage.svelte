<!--
  A picture the browser draws itself (PNG, JPEG, WebP, GIF, SVG…), with the
  same zoom every other preview has: from the header, by pinching, and
  panned by scrolling once it is larger than the panel. At 100% of "fit" it
  sits whole in the panel, never upscaled past its own size.
-->
<script lang="ts">
	import { pinchZoom } from '$frontend/utils/preview-zoom';
	import type { FileViewerControls } from '$frontend/utils/file-viewer';

	interface Props {
		src: string;
		alt: string;
		onError?: () => void;
		onControls?: (controls: FileViewerControls | null) => void;
	}

	const { src, alt, onError, onControls }: Props = $props();

	const STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];

	let frame = $state<HTMLDivElement | null>(null);
	let natural = $state<{ width: number; height: number } | null>(null);
	let frameSize = $state({ width: 0, height: 0 });
	/** Zoom relative to fitting the panel. */
	let zoom = $state(1);

	/** How much the picture is scaled to fit the panel: never above its own size. */
	const fitScale = $derived.by(() => {
		if (!natural || !frameSize.width || !frameSize.height) return 1;
		return Math.min(1, frameSize.width / natural.width, frameSize.height / natural.height);
	});
	const scale = $derived(fitScale * zoom);
	const size = $derived(natural ? { width: natural.width * scale, height: natural.height * scale } : null);

	function stepTo(direction: 1 | -1) {
		const current = scale;
		const next =
			direction > 0
				? (STEPS.find((step) => step > current + 0.001) ?? STEPS[STEPS.length - 1])
				: ([...STEPS].reverse().find((step) => step < current - 0.001) ?? STEPS[0]);
		zoom = next / fitScale;
	}

	const zoomIn = () => stepTo(1);
	const zoomOut = () => stepTo(-1);
	const resetZoom = () => (zoom = 1);

	$effect(() => {
		void src;
		zoom = 1;
		natural = null;
	});

	$effect(() => {
		if (!onControls) return;
		if (!natural) {
			onControls(null);
			return;
		}
		onControls({
			zoom: {
				scale,
				label: `${Math.round(scale * 100)}%`,
				canZoomIn: scale < STEPS[STEPS.length - 1] - 0.001,
				canZoomOut: scale > STEPS[0] + 0.001,
				canReset: Math.abs(zoom - 1) > 0.001
			},
			canPrint: false,
			zoomIn,
			zoomOut,
			resetZoom,
			print: () => {},
			page: null,
			goToPage: () => {},
			sidebar: null,
			sidebarNoun: 'pages',
			toggleSidebar: () => {},
			startSlideshow: null,
			tools: [],
			playback: null
		});
	});

	$effect(() => () => onControls?.(null));

	$effect(() => {
		if (!frame) return;
		const observer = new ResizeObserver(([entry]) => {
			frameSize = { width: entry.contentRect.width, height: entry.contentRect.height };
		});
		observer.observe(frame);
		return () => observer.disconnect();
	});
</script>

<div bind:this={frame} class="h-full w-full overflow-auto checkerboard-bg" use:pinchZoom={{ zoomIn, zoomOut }}>
	<div class="min-h-full min-w-full flex items-center justify-center w-max h-max">
		<img
			{src}
			{alt}
			draggable="false"
			class="block max-w-none select-none"
			style={size ? `width: ${size.width}px; height: ${size.height}px;` : 'max-width: 100%; max-height: 100%;'}
			onload={(event) => {
				const image = event.currentTarget as HTMLImageElement;
				// An SVG without a size of its own just fits the panel.
				natural = image.naturalWidth && image.naturalHeight ? { width: image.naturalWidth, height: image.naturalHeight } : null;
			}}
			onerror={() => onError?.()}
		/>
	</div>
</div>

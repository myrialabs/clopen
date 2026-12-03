<!--
  A file drawn by File Viewer: PDF, Office, HEIC/TIFF, diagrams and the
  binary inspector from the bundle; the rest of its formats once the preview
  pack is installed. Read-only. Its colours and type follow Clopen's theme
  and font size as they change; the page of a document stays as its author
  made it.
-->
<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import LoadingSpinner from '$frontend/components/common/feedback/LoadingSpinner.svelte';
	import PreviewPackPrompt from './PreviewPackPrompt.svelte';
	import { themeStore } from '$frontend/stores/ui/theme.svelte';
	import { settings } from '$frontend/stores/features/settings.svelte';
	import { isPreviewPackReady, loadPreviewPackStatus, previewPackState } from '$frontend/stores/features/preview-pack.svelte';
	import { needsPreviewPack, viewerCategory, viewerFileName } from '$frontend/utils/file-type';
	import { pinchZoom, type PinchZoomTarget } from '$frontend/utils/preview-zoom';
	import { openPreviewLink } from '$frontend/utils/preview-links';
	import {
		mountFileViewer,
		type FileViewerControls,
		type FileViewerFailureInfo,
		type MountedFileViewer
	} from '$frontend/utils/file-viewer';
	import { getAttachmentIcon } from '$frontend/utils/file-icon-mappings';
	import { debug } from '$shared/utils/logger';

	interface Props {
		data: Blob;
		fileName: string;
		/** The file's MIME type, for names that don't say what they are. */
		mediaType?: string | null;
		/** Called when the file can't be drawn, so the host can offer the file instead. */
		onFailed?: (reason: string, detail: string | null) => void;
		/** Zoom and print, for the header above the preview. Null while nothing is drawn. */
		onControls?: (controls: FileViewerControls | null) => void;
		/** Where the file is, so a link in it that names another file can be opened. */
		filePath?: string;
	}

	const { data, fileName, mediaType, onFailed, onControls, filePath = '' }: Props = $props();

	/** Clopen's default font size, when settings haven't loaded. */
	const DEFAULT_FONT_SIZE = 13;
	/**
	 * The root size the renderers' interfaces are drawn for. Clopen's text is
	 * smaller (13px by default), so their type shrinks to match it and grows
	 * with Clopen's font size.
	 */
	const RENDERER_ROOT_SIZE = 16;
	/** Renderers whose own pinch jumps several zoom levels at once; Clopen's zoom takes it. */
	const OWN_PINCH_TOO_COARSE = new Set(['mindmap']);

	const viewerName = $derived(viewerFileName(fileName, mediaType));
	const appearance = $derived({ dark: themeStore.isDark, fontScale: (settings.fontSize || DEFAULT_FONT_SIZE) / RENDERER_ROOT_SIZE });
	const needsPack = $derived(needsPreviewPack(viewerName));
	const packReady = $derived(!needsPack || isPreviewPackReady());

	let container = $state<HTMLDivElement | null>(null);
	let isLoading = $state(true);
	let failure = $state<{ reason: string; detail: string | null } | null>(null);
	// Where a pinch goes: the viewer's zoom, once it says it has one.
	let zoomTarget = $state<PinchZoomTarget | null>(null);
	let viewer: MountedFileViewer | null = null;
	let generation = 0;

	$effect(() => {
		if (needsPack) void loadPreviewPackStatus();
	});

	// A new file, or the pack arriving, draws again; a change of theme or font
	// size only restyles what is drawn (below).
	$effect(() => {
		const target = container;
		const source = data;
		const name = viewerName;
		const withPack = needsPack;
		const ready = packReady;
		if (!target || !ready) return;
		const current = ++generation;
		isLoading = true;
		failure = null;
		zoomTarget = null;
		viewer?.destroy();
		viewer = null;
		onControls?.(null);
		target.replaceChildren();
		const fail = (reason: string, detail: string | null) => {
			if (current !== generation || failure) return;
			failure = { reason, detail };
			onControls?.(null);
			onFailed?.(reason, detail);
		};
		mountFileViewer(target, source, name, {
			appearance: untrack(() => appearance),
			withPack,
			onControls: (controls) => {
				if (current !== generation || failure) return;
				zoomTarget = controls.zoom
					? { zoomIn: controls.zoomIn, zoomOut: controls.zoomOut, takeOver: OWN_PINCH_TOO_COARSE.has(viewerCategory(name) ?? '') }
					: null;
				onControls?.(controls);
			},
			onLink: (href, scrollTo) => void openPreviewLink(href, untrack(() => filePath), scrollTo),
			onFailure: (info: FileViewerFailureInfo) =>
				fail(info.unsupported ? "There's no preview for this kind of file." : "This file couldn't be read.", info.unsupported ? null : info.detail)
		})
			.then((mounted) => {
				if (current !== generation) {
					mounted.destroy();
					return;
				}
				viewer = mounted;
				mounted.setAppearance(untrack(() => appearance));
			})
			.catch((error) => {
				if (current !== generation) return;
				debug.error('file', `Failed to render ${name}:`, error);
				fail("This file couldn't be read.", error instanceof Error ? error.message : null);
			})
			.finally(() => {
				if (current === generation) isLoading = false;
			});
	});

	$effect(() => {
		// Read before the null check, or the effect would track nothing while
		// the first file is still loading and never run again.
		const next = appearance;
		viewer?.setAppearance(next);
	});

	onDestroy(() => {
		generation++;
		viewer?.destroy();
		viewer = null;
		onControls?.(null);
	});

	// The space around a document follows the theme; its page keeps its own
	// colour. A picture sits on the same checkerboard as every other image
	// preview, so its transparent parts read as transparent.
	const isPicture = $derived(viewerCategory(viewerName) === 'image');
	const backdrop = $derived(isPicture ? 'checkerboard-bg' : appearance.dark ? 'bg-slate-950' : 'bg-slate-100');
</script>

{#if needsPack && !packReady}
	{#if previewPackState.loaded}
		<PreviewPackPrompt {fileName} />
	{:else}
		<div class="flex items-center justify-center h-full">
			<LoadingSpinner size="lg" />
		</div>
	{/if}
{:else}
	<div class="relative h-full w-full overflow-hidden {backdrop}" use:pinchZoom={zoomTarget}>
		<div bind:this={container} class="absolute inset-0" class:invisible={failure !== null}></div>
		{#if isLoading}
			<div class="absolute inset-0 flex items-center justify-center {backdrop}">
				<LoadingSpinner size="lg" />
			</div>
		{:else if failure !== null && !onFailed}
			<div class="absolute inset-0 flex flex-col items-center justify-center gap-3 p-8 text-center bg-white dark:bg-slate-900">
				<Icon name={getAttachmentIcon(fileName, mediaType ?? '')} class="w-14 h-14" />
				<span class="text-sm font-semibold text-slate-900 dark:text-slate-100 break-all">{fileName}</span>
				<p class="m-0 text-xs text-slate-500 dark:text-slate-400 max-w-xs">{failure.reason}</p>
				{#if failure.detail}
					<p class="m-0 text-2xs text-slate-400 dark:text-slate-500 max-w-xs break-words">{failure.detail}</p>
				{/if}
			</div>
		{/if}
	</div>
{/if}

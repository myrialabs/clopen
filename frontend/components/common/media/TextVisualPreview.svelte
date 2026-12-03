<!--
  The rendered side of a human-readable text file — the "Preview" half of a
  Preview / Code switch. The text stays editable in the code view; this only
  draws whatever it currently says. Clopen draws Markdown, HTML, notebooks,
  CSV, diffs and SVG; File Viewer the rest (diagrams, maps, models, Typst,
  mail).
-->
<script lang="ts">
	import MarkdownPreview from './MarkdownPreview.svelte';
	import FileViewerPreview from './FileViewerPreview.svelte';
	import HtmlPreview from './HtmlPreview.svelte';
	import NotebookPreview from './NotebookPreview.svelte';
	import CsvPreview from './CsvPreview.svelte';
	import PatchPreview from './PatchPreview.svelte';
	import ZoomableImage from './ZoomableImage.svelte';
	import { pinchZoom } from '$frontend/utils/preview-zoom';
	import type { TextPreviewKind } from '$frontend/utils/file-type';
	import type { FileViewerControls } from '$frontend/utils/file-viewer';

	interface Props {
		kind: TextPreviewKind;
		content: string;
		fileName: string;
		/** Where the file is, for links in it. */
		filePath?: string;
		/** Zoom and print for the header, when File Viewer draws the preview. */
		onControls?: (controls: FileViewerControls | null) => void;
	}

	const { kind, content, fileName, filePath, onControls }: Props = $props();

	const asFile = $derived(kind === 'viewer' ? new Blob([content], { type: 'text/plain' }) : null);

	// An SVG shown as an image: its scripts and external references don't run there.
	const svgUrl = $derived(kind === 'svg' ? URL.createObjectURL(new Blob([content], { type: 'image/svg+xml' })) : null);
	$effect(() => {
		const url = svgUrl;
		return () => {
			if (url) URL.revokeObjectURL(url);
		};
	});
</script>

<!-- A pinch over a preview that has no zoom of its own leaves Clopen alone. -->
<div class="h-full w-full" use:pinchZoom={null}>
	{#if kind === 'markdown'}
		<MarkdownPreview {content} />
	{:else if kind === 'html'}
		<HtmlPreview {content} title={fileName} />
	{:else if kind === 'notebook'}
		<NotebookPreview {content} />
	{:else if kind === 'csv'}
		<CsvPreview {content} {fileName} />
	{:else if kind === 'patch'}
		<PatchPreview {content} />
	{:else if kind === 'svg' && svgUrl}
		<ZoomableImage src={svgUrl} alt={fileName} {onControls} />
	{:else if asFile}
		<FileViewerPreview data={asFile} {fileName} {filePath} {onControls} />
	{/if}
</div>

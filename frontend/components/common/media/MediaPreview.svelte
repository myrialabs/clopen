<!--
  One viewer for every file preview: the Files panel, Git diffs, the SSH file
  browser, archive entries and chat attachments.

  - Clopen draws images, audio and video with the browser's own elements,
    lists archives, shows fonts as a specimen and reads SQLite on the server.
    Whether a medium plays is up to the browser; when it can't, the viewer
    says so and offers the file instead.
  - File Viewer draws the rest — PDF, Office, HEIC/TIFF, diagrams, and with
    the preview pack the less common formats — and opens bytes nothing
    recognises in its binary inspector.
  - With `textPreview`, a file that reads as text is shown as text — what an
    attached log or source file needs — and rendered when its format has a
    rendered form (Markdown, CSV, HTML, a notebook, a diagram…).
-->
<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import LoadingSpinner from '$frontend/components/common/feedback/LoadingSpinner.svelte';
	import FileViewerPreview from './FileViewerPreview.svelte';
	import ArchivePreview from './ArchivePreview.svelte';
	import FontPreview from './FontPreview.svelte';
	import SqlitePreview from './SqlitePreview.svelte';
	import TextVisualPreview from './TextVisualPreview.svelte';
	import ZoomableImage from './ZoomableImage.svelte';
	import { previewKind, textPreviewKind } from '$frontend/utils/file-type';
	import { pinchZoom } from '$frontend/utils/preview-zoom';
	import type { FileViewerControls } from '$frontend/utils/file-viewer';
	import { isBinaryBytes } from '$shared/utils/binary-sniff';
	import { getAttachmentIcon } from '$frontend/utils/file-icon-mappings';
	import { formatFileSize } from '$frontend/utils/format';
	import { debug } from '$shared/utils/logger';
	import ws from '$frontend/utils/ws';

	interface Props {
		/** File name for type detection */
		fileName: string;
		/** Absolute path used to load binary content via ws */
		filePath: string;
		/** The file's MIME type, when the name alone doesn't tell (a pasted "image"). */
		mediaType?: string;
		/** Bump to force a reload of the same path (e.g. after an in-place edit). */
		reloadToken?: number;
		/**
		 * How the file's bytes are fetched. Defaults to reading a project file
		 * over the WebSocket; the SSH file browser passes a loader that pulls the
		 * bytes off the remote host, and chat attachments decode their own — so
		 * every panel previews through this one component.
		 */
		loadBlob?: (path: string) => Promise<Blob | null>;
		/** Show a file that reads as text as text (rendered when its format has a rendered form). */
		textPreview?: boolean;
		/** Zoom and print for the header above, when File Viewer draws the file. */
		onControls?: (controls: FileViewerControls | null) => void;
	}

	const { fileName, filePath, mediaType, reloadToken = 0, loadBlob, textPreview = false, onControls }: Props = $props();

	/** Larger text is cut here — a preview, not an editor. */
	const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024;

	// What the file is, as values rather than the props' getters. A prop passed
	// as `fileName={item.name}` reaches here as a getter on `item`, so every new
	// `item` object — a chat rebuilds its attachments on each streamed token —
	// re-ran the load for the same file and the preview flickered.
	const sourceName = $derived(fileName);
	const sourcePath = $derived(filePath);
	const sourceReload = $derived(reloadToken);

	const kind = $derived(previewKind(fileName, mediaType));
	const textKind = $derived(textPreviewKind(fileName));

	let blob = $state<Blob | null>(null);
	let blobUrl = $state<string | null>(null);
	let text = $state<string | null>(null);
	let textTruncated = $state(false);
	let isLoading = $state(false);
	let loadFailed = $state(false);
	// The browser had the bytes but couldn't show them, and why.
	let unsupported = $state(false);
	let viewerFailure = $state<{ reason: string; detail: string | null } | null>(null);
	let generation = 0;

	const bytesType = $derived(mediaType ?? (blob?.type && blob.type !== 'application/octet-stream' ? blob.type : undefined));
	// A database on the server's disk is read there, not downloaded. One that
	// turns out not to be SQLite falls back to the bytes.
	let notSqlite = $state(false);
	const serverDatabase = $derived(kind === 'database' && !loadBlob && !notSqlite);
	$effect.pre(() => {
		void sourcePath;
		notSqlite = false;
	});

	function cleanup() {
		if (blobUrl) URL.revokeObjectURL(blobUrl);
		blobUrl = null;
		blob = null;
		text = null;
		textTruncated = false;
		unsupported = false;
		viewerFailure = null;
		loadFailed = false;
	}

	/** The default source: a file in the open project, read over the socket. */
	async function readProjectFile(path: string): Promise<Blob | null> {
		const response = await ws.http('files:read-content', { path });
		if (response.content === '') return new Blob([], { type: response.contentType || 'application/octet-stream' });
		if (!response.content) return null;
		const binaryString = atob(response.content);
		const bytes = new Uint8Array(binaryString.length);
		for (let index = 0; index < binaryString.length; index++) {
			bytes[index] = binaryString.charCodeAt(index);
		}
		return new Blob([bytes], { type: response.contentType || 'application/octet-stream' });
	}

	/** The text of a file that reads as UTF-8 text, or null for binary bytes. */
	async function readAsText(source: Blob): Promise<{ text: string; truncated: boolean } | null> {
		const truncated = source.size > MAX_TEXT_PREVIEW_BYTES;
		const bytes = new Uint8Array(await source.slice(0, MAX_TEXT_PREVIEW_BYTES).arrayBuffer());
		if (isBinaryBytes(bytes)) return null;
		try {
			// A cut can split a multi-byte character; only the end may be broken.
			const decoded = new TextDecoder('utf-8', { fatal: !truncated }).decode(bytes);
			return { text: decoded, truncated };
		} catch {
			return null;
		}
	}

	async function load(path: string, currentKind: typeof kind) {
		const current = ++generation;
		isLoading = true;
		try {
			const loaded = await (loadBlob ?? readProjectFile)(path);
			if (current !== generation) return;
			if (!loaded) {
				loadFailed = true;
				return;
			}
			blob = loaded;
			if (loaded.size === 0) {
				viewerFailure = { reason: 'This file is empty.', detail: null };
				unsupported = true;
				return;
			}
			const readable = textPreview ? await readAsText(loaded) : null;
			if (current !== generation) return;
			if (readable) {
				text = readable.text;
				textTruncated = readable.truncated;
			} else if (currentKind === 'image' || currentKind === 'audio' || currentKind === 'video') {
				blobUrl = URL.createObjectURL(loaded);
			}
		} catch (err) {
			if (current !== generation) return;
			debug.error('file', 'Failed to load binary content:', err);
			loadFailed = true;
		} finally {
			if (current === generation) isLoading = false;
		}
	}

	$effect(() => {
		const name = sourceName;
		const path = sourcePath;
		const currentKind = kind;
		const readOnServer = serverDatabase;
		// Track reloadToken so an in-place edit re-fetches the same path.
		void sourceReload;
		untrack(() => {
			cleanup();
			if (name && path && !readOnServer) void load(path, currentKind);
		});
	});

	onDestroy(() => {
		generation++;
		cleanup();
	});

	function download() {
		if (!blob) return;
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		link.href = url;
		link.download = fileName;
		document.body.appendChild(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	function openInNewTab() {
		if (!blob) return;
		const url = URL.createObjectURL(blob);
		window.open(url, '_blank', 'noopener');
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
	}

	const unsupportedReason = $derived.by(() => {
		if (viewerFailure) return viewerFailure.reason;
		switch (kind) {
			case 'image':
				return "This browser can't display this image format.";
			case 'audio':
				return "This browser can't play this audio format.";
			case 'video':
				return "This browser can't play this video format.";
			default:
				return "This file couldn't be read.";
		}
	});
</script>

{#snippet fallback(reason: string)}
	<div class="flex flex-col items-center justify-center h-full gap-3 p-8 text-center">
		<Icon name={getAttachmentIcon(fileName, mediaType ?? blob?.type ?? '')} class="w-14 h-14" />
		<div class="flex flex-col gap-1 min-w-0 max-w-full">
			<span class="text-sm font-semibold text-slate-900 dark:text-slate-100 break-all">{fileName}</span>
			{#if blob}
				<span class="text-xs text-slate-500">{formatFileSize(blob.size)}</span>
			{/if}
		</div>
		<p class="text-xs text-slate-500 dark:text-slate-400 max-w-xs">{reason}</p>
		{#if viewerFailure?.detail}
			<p class="-mt-2 text-2xs text-slate-400 dark:text-slate-500 max-w-xs break-words">{viewerFailure.detail}</p>
		{/if}
		{#if blob}
			<div class="flex flex-wrap justify-center gap-2">
				<button
					type="button"
					class="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium transition-colors"
					onclick={download}
				>
					<Icon name="lucide:download" class="w-3.5 h-3.5" />
					Download
				</button>
				<button
					type="button"
					class="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium transition-colors"
					onclick={openInNewTab}
				>
					<Icon name="lucide:external-link" class="w-3.5 h-3.5" />
					Open in new tab
				</button>
			</div>
		{/if}
	</div>
{/snippet}

<!-- A pinch over a preview that has no zoom of its own leaves Clopen alone. -->
<div class="h-full w-full" use:pinchZoom={null}>
	{#if serverDatabase}
		<SqlitePreview {fileName} {filePath} onFailed={() => (notSqlite = true)} />
	{:else if isLoading}
		<div class="flex items-center justify-center h-full">
			<LoadingSpinner size="lg" />
		</div>
	{:else if loadFailed}
		<div class="flex flex-col items-center justify-center h-full gap-2 text-slate-500 text-xs">
			<Icon name="lucide:file-x" class="w-8 h-8 opacity-40" />
			<span>Failed to load preview</span>
		</div>
	{:else if unsupported}
		{@render fallback(unsupportedReason)}
	{:else if text !== null && textKind && !textTruncated}
		<TextVisualPreview kind={textKind} content={text} {fileName} {filePath} {onControls} />
	{:else if text !== null}
		<div class="h-full overflow-auto bg-white dark:bg-slate-950">
			<pre class="p-4 text-xs leading-relaxed font-mono text-slate-800 dark:text-slate-200 whitespace-pre-wrap break-words">{text}</pre>
			{#if textTruncated}
				<div class="px-4 pb-4 text-xs text-slate-500">Showing the first {formatFileSize(MAX_TEXT_PREVIEW_BYTES)}. Download the file to see all of it.</div>
			{/if}
		</div>
	{:else if kind === 'archive' && blob}
		<ArchivePreview data={blob} {fileName} />
	{:else if kind === 'font' && blob}
		<FontPreview data={blob} {fileName} />
	{:else if (kind === 'viewer' || kind === 'database') && blob}
		<FileViewerPreview data={blob} {fileName} {filePath} mediaType={bytesType} onFailed={(reason, detail) => {
				viewerFailure = { reason, detail };
				unsupported = true;
			}} {onControls} />
	{:else if kind === 'image'}
		{#if blobUrl}
			<ZoomableImage src={blobUrl} alt={fileName} onError={() => (unsupported = true)} {onControls} />
		{:else}
			<div class="h-full checkerboard-bg"></div>
		{/if}
	{:else if kind === 'audio'}
		<div class="flex flex-col items-center justify-center h-full p-8 bg-slate-100 dark:bg-slate-950">
			<Icon name="lucide:music" class="w-16 h-16 text-violet-400 mb-6" />
			<h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-4 break-all text-center">
				{fileName}
			</h3>
			{#if blobUrl}
				<audio controls class="w-full max-w-md" src={blobUrl} onerror={() => (unsupported = true)}>
					Your browser does not support the audio element.
				</audio>
			{/if}
		</div>
	{:else if kind === 'video'}
		<div class="h-full overflow-hidden bg-black">
			{#if blobUrl}
				<!-- svelte-ignore a11y_media_has_caption -->
				<video
					controls
					playsinline
					class="w-full h-full object-contain"
					src={blobUrl}
					onerror={() => (unsupported = true)}
				>
					Your browser does not support the video element.
				</video>
			{/if}
		</div>
	{/if}
</div>

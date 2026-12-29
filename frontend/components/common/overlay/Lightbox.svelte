<!--
  Full-screen viewer for chat attachments — the ones in the message box and
  the ones in sent messages. Shows one file at a time through MediaPreview (the
  same viewer as the Files panel) and steps through the rest with the arrows,
  the keyboard or a swipe, each one under the number `@N` refers to. An
  attached folder shows what is in it; any file in it opens in the same viewer.
-->
<script lang="ts" module>
	export interface ViewerItem {
		name: string;
		mediaType: string;
		/** Size in bytes, when known before loading. */
		size?: number;
		/** The attachment's number in its message — what `@N` names. */
		number?: number;
		/** The bytes, for a file held in the browser. */
		base64?: string;
		/** The file itself, for one picked in this browser and not uploaded yet. */
		file?: Blob;
		/** The stored original of a chat attachment (backend/chat/attachment-store.ts). */
		blob?: string;
		/** Where the file is on the server, for one saved there. */
		path?: string;
		/** A folder's files, when this browser has them; otherwise they are read from `blob`. */
		folder?: FolderViewEntry[];
	}

	/** A file inside an attached folder. */
	export interface FolderViewEntry {
		/** Path inside the folder, `/`-separated. */
		path: string;
		size: number;
		mediaType: string;
		file?: Blob;
		blob?: string;
	}
</script>

<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import MediaPreview from '$frontend/components/common/media/MediaPreview.svelte';
	import { getAttachmentIcon } from '$frontend/utils/file-icon-mappings';
	import { formatFileSize } from '$frontend/utils/format';
	import { isImageFile } from '$frontend/utils/file-type';
	import { base64ToBlob } from '$frontend/utils/base64';
	import { fetchStoredAttachment } from '$frontend/utils/attachment-upload';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import OverlaySurface from './OverlaySurface.svelte';
	import { debug } from '$shared/utils/logger';
	import { FOLDER_MEDIA_TYPE } from '$shared/constants/attachments';
	import ws from '$frontend/utils/ws';

	interface Props {
		isOpen: boolean;
		items: ViewerItem[];
		/** The item on screen. */
		index?: number;
		onClose: () => void;
	}

	let { isOpen = $bindable(), items, index = $bindable(0), onClose }: Props = $props();

	const item = $derived(items[Math.min(Math.max(index, 0), Math.max(items.length - 1, 0))] as ViewerItem | undefined);
	const hasMany = $derived(items.length > 1);

	// ── Folders ──
	let folderEntries = $state<FolderViewEntry[] | null>(null);
	let folderError = $state<string | null>(null);
	/** The file of the folder that is open, if one is. */
	let openedEntry = $state<FolderViewEntry | null>(null);

	// A folder's list: from this browser while it has the files, otherwise
	// from the stored folder. Stepping to another item closes what was open.
	$effect(() => {
		const target = item;
		openedEntry = null;
		folderEntries = null;
		folderError = null;
		if (!target || target.mediaType !== FOLDER_MEDIA_TYPE) return;
		if (target.folder) {
			folderEntries = target.folder;
			return;
		}
		if (!target.blob) {
			folderError = 'This folder is not available any more';
			return;
		}
		let stale = false;
		fetchStoredAttachment(target.blob, 'application/json')
			.then((data) => data.text())
			.then((text) => {
				if (stale) return;
				const manifest = JSON.parse(text) as { entries?: FolderViewEntry[] };
				folderEntries = (manifest.entries ?? []).map(({ path, size, mediaType, blob }) => ({ path, size, mediaType, blob }));
			})
			.catch((error) => {
				debug.warn('chat', `Could not read folder ${target.name}:`, error);
				if (!stale) folderError = error instanceof Error ? error.message : 'Could not read the folder';
			});
		return () => {
			stale = true;
		};
	});

	/** A folder's file as something the viewer shows. */
	function entryItem(entry: FolderViewEntry): ViewerItem {
		return { name: entry.path.split('/').pop() || entry.path, mediaType: entry.mediaType, size: entry.size, file: entry.file, blob: entry.blob };
	}

	/** What is on screen: the item, or the file of the folder that is open. */
	const shown = $derived(item && openedEntry ? entryItem(openedEntry) : item);
	const showsFolder = $derived(shown?.mediaType === FOLDER_MEDIA_TYPE);

	/**
	 * What a file is, independent of the object describing it. The chat
	 * rebuilds its items whenever its messages change — on every streamed token
	 * while a response runs — so keying the preview (and the read cache) on the
	 * object remounted the file each time and the viewer flickered.
	 */
	function identityOf(target: ViewerItem): string {
		return [target.blob ?? target.path ?? '', target.name, target.mediaType, target.size ?? '', target.number ?? '', target.base64?.length ?? '', target.file ? 'local' : ''].join('\u0000');
	}

	const itemKey = $derived(shown ? identityOf(shown) : '');

	// Each file is read once, however often it is shown or downloaded.
	const loads = new Map<string, Promise<Blob | null>>();

	function blobOf(target: ViewerItem): Promise<Blob | null> {
		const key = identityOf(target);
		let load = loads.get(key);
		if (!load) {
			load = (async () => {
				if (target.file) return target.file;
				if (target.base64 !== undefined) return base64ToBlob(target.base64, target.mediaType);
				// The original as attached, whatever the agent did to the chat's copy since.
				if (target.blob) return fetchStoredAttachment(target.blob, target.mediaType);
				if (target.path) {
					const response = await ws.http('files:read-content', { path: target.path });
					if (!response.content) return null;
					return base64ToBlob(response.content, target.mediaType || response.contentType);
				}
				return null;
			})().catch((error) => {
				debug.warn('chat', `Could not read ${target.name}:`, error);
				loads.delete(key);
				return null;
			});
			loads.set(key, load);
		}
		return load;
	}

	function step(direction: 1 | -1) {
		if (!hasMany) return;
		index = (index + direction + items.length) % items.length;
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			goBack();
		} else if (event.key === 'ArrowRight' && hasMany) {
			event.preventDefault();
			step(1);
		} else if (event.key === 'ArrowLeft' && hasMany) {
			event.preventDefault();
			step(-1);
		}
	}

	// A horizontal swipe over an image moves to the next or previous file.
	// Documents keep their swipes: they scroll and zoom.
	let touchStart: { x: number; y: number } | null = null;
	function handleTouchStart(event: TouchEvent) {
		if (event.touches.length !== 1 || !item || !isImageFile(item.name, item.mediaType)) {
			touchStart = null;
			return;
		}
		touchStart = { x: event.touches[0].clientX, y: event.touches[0].clientY };
	}
	function handleTouchEnd(event: TouchEvent) {
		if (!touchStart) return;
		const touch = event.changedTouches[0];
		const dx = touch.clientX - touchStart.x;
		const dy = touch.clientY - touchStart.y;
		touchStart = null;
		if (Math.abs(dx) > 60 && Math.abs(dy) < 50) step(dx < 0 ? 1 : -1);
	}

	async function download() {
		if (!shown) return;
		const target = shown;
		const blob = await blobOf(target);
		if (!blob) return;
		const url = URL.createObjectURL(blob);
		const link = document.createElement('a');
		link.href = url;
		link.download = target.name;
		document.body.appendChild(link);
		link.click();
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	async function openInNewTab() {
		if (!shown) return;
		const target = shown;
		// Opened before the await, or a mobile browser blocks it as a popup.
		const tab = window.open('', '_blank');
		const blob = await blobOf(target);
		if (!blob) {
			tab?.close();
			return;
		}
		const url = URL.createObjectURL(blob);
		if (tab) tab.location.href = url;
		else window.open(url, '_blank');
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
	}

	/** Back leaves a file of a folder first, then the viewer. */
	function goBack() {
		if (openedEntry) openedEntry = null;
		else onClose();
	}

	function handlePanelKeydown(event: KeyboardEvent) {
		event.stopPropagation();
		if (!event.defaultPrevented) handleKeydown(event);
	}
</script>

{#if isOpen && item}
	<OverlaySurface
		mode={viewport.isPhone ? 'fullscreen' : 'dialog'}
		{onClose}
		onBack={goBack}
		onKeydown={handleKeydown}
		onPanelKeydown={handlePanelKeydown}
		label="View attachment"
		dialogClass="flex flex-col w-full max-w-6xl h-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl overflow-hidden"
		fullscreenClass="bg-white dark:bg-slate-900"
	>
		<!-- Header: which file, where in the set, and what can be done with it -->
		<div class="flex items-center gap-2 px-2 sm:px-4 py-2 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-800 shrink-0">
			{#if openedEntry}
				<button type="button" onclick={() => (openedEntry = null)} class="inline-flex items-center justify-center w-9 h-9 rounded-lg hover:bg-violet-500/10 transition-colors shrink-0" aria-label="Back to the folder" title="Back to {item.name} (Esc)">
					<Icon name="lucide:arrow-left" class="w-5 h-5" />
				</button>
			{/if}
			{#if item.number}
				<span class="inline-flex items-center justify-center min-w-6 h-6 px-1.5 rounded-md bg-violet-600 text-white text-xs font-semibold tabular-nums shrink-0" title="Write @{item.number} to refer to this file">
					@{item.number}
				</span>
			{/if}
			<Icon name={getAttachmentIcon(shown!.name, shown!.mediaType)} class="w-5 h-5 shrink-0" />
			<div class="min-w-0 flex-1">
				<div class="text-sm font-medium truncate" title={openedEntry ? `${item.name}/${openedEntry.path}` : shown!.name}>
					{#if openedEntry}<span class="text-slate-500 dark:text-slate-400">{item.name}/</span>{openedEntry.path}{:else}{shown!.name}{/if}
				</div>
				{#if showsFolder && folderEntries}
					<div class="text-xs text-slate-500 dark:text-slate-400">{folderEntries.length} {folderEntries.length === 1 ? 'file' : 'files'}{#if shown!.size !== undefined} · {formatFileSize(shown!.size)}{/if}</div>
				{:else if shown!.size !== undefined}
					<div class="text-xs text-slate-500 dark:text-slate-400">{formatFileSize(shown!.size)}</div>
				{/if}
			</div>

			{#if hasMany}
				<div class="flex items-center gap-0.5 shrink-0">
					<button type="button" onclick={() => step(-1)} class="inline-flex items-center justify-center w-9 h-9 rounded-lg hover:bg-violet-500/10 transition-colors" aria-label="Previous file" title="Previous (←)">
						<Icon name="lucide:chevron-left" class="w-5 h-5" />
					</button>
					<span class="text-xs tabular-nums text-slate-500 dark:text-slate-400 min-w-10 text-center">{index + 1} / {items.length}</span>
					<button type="button" onclick={() => step(1)} class="inline-flex items-center justify-center w-9 h-9 rounded-lg hover:bg-violet-500/10 transition-colors" aria-label="Next file" title="Next (→)">
						<Icon name="lucide:chevron-right" class="w-5 h-5" />
					</button>
				</div>
				<span class="w-px h-5 bg-slate-200 dark:bg-slate-700 shrink-0"></span>
			{/if}

			{#if !showsFolder}
				<button type="button" onclick={openInNewTab} class="inline-flex items-center justify-center w-9 h-9 rounded-lg hover:bg-violet-500/10 transition-colors shrink-0" aria-label="Open in new tab" title="Open in new tab">
					<Icon name="lucide:external-link" class="w-4.5 h-4.5" />
				</button>
				<button type="button" onclick={download} class="inline-flex items-center justify-center w-9 h-9 rounded-lg hover:bg-violet-500/10 transition-colors shrink-0" aria-label="Download" title="Download">
					<Icon name="lucide:download" class="w-4.5 h-4.5" />
				</button>
			{/if}
			<button type="button" onclick={onClose} class="inline-flex items-center justify-center w-9 h-9 rounded-lg hover:bg-violet-500/10 transition-colors shrink-0" aria-label="Close" title="Close (Esc)">
				<Icon name="lucide:x" class="w-5 h-5" />
			</button>
		</div>

		<!-- The file -->
		<div
			class="flex-1 min-h-0 w-full"
			ontouchstart={handleTouchStart}
			ontouchend={handleTouchEnd}
			role="presentation"
		>
			<div class="h-full w-full overflow-hidden">
				{#if showsFolder}
					<!-- The folder: every file in it, each one opens in this viewer -->
					<div class="h-full overflow-y-auto p-2" role="list" aria-label="Files in {item.name}">
						{#if folderError}
							<p class="p-4 text-sm text-slate-500 dark:text-slate-400">{folderError}</p>
						{:else if !folderEntries}
							<p class="p-4 text-sm text-slate-500 dark:text-slate-400">Reading the folder…</p>
						{:else if folderEntries.length === 0}
							<p class="p-4 text-sm text-slate-500 dark:text-slate-400">This folder is empty.</p>
						{:else}
							{#each folderEntries as entry (entry.path)}
								<button
									type="button"
									role="listitem"
									onclick={() => (openedEntry = entry)}
									class="flex items-center gap-2.5 w-full px-3 py-2 rounded-lg text-left hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
								>
									<Icon name={getAttachmentIcon(entry.path, entry.mediaType)} class="w-5 h-5 shrink-0" />
									<span class="min-w-0 flex-1 truncate text-sm text-slate-700 dark:text-slate-200" title={entry.path}>
										{#if entry.path.includes('/')}<span class="text-slate-400 dark:text-slate-500">{entry.path.slice(0, entry.path.lastIndexOf('/') + 1)}</span>{/if}{entry.path.split('/').pop()}
									</span>
									<span class="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">{formatFileSize(entry.size)}</span>
								</button>
							{/each}
						{/if}
					</div>
				{:else}
					{#key itemKey}
						{@const current = shown!}
						<MediaPreview
							fileName={current.name}
							filePath={current.path ?? `attachment:${index}:${openedEntry?.path ?? current.name}`}
							mediaType={current.mediaType}
							loadBlob={() => blobOf(current)}
							textPreview
						/>
					{/key}
				{/if}
			</div>
		</div>
	</OverlaySurface>
{/if}

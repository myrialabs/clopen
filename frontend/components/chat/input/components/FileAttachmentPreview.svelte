<!--
  The files attached to the message being written: one row of equal cards that
  scrolls sideways, so it is as tall with two hundred files as with one and the
  message box below never gets pushed out of view. Each card carries the
  number `@N` refers to; clicking it opens the viewer on that file.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Lightbox, { type ViewerItem } from '$frontend/components/common/overlay/Lightbox.svelte';
	import { getAttachmentIcon } from '$frontend/utils/file-icon-mappings';
	import { formatFileSize } from '$frontend/utils/format';
	import { mentionToken } from '$shared/utils/attachment-mentions';
	import { describeContext, sourceNoun } from '$shared/utils/context-document';
	import { CONTEXT_ICONS } from '$frontend/utils/context-icons';
	import { sendTargetOf, watchSendTargets } from '$frontend/stores/features/note-send-targets.svelte';
	import type { FileAttachment } from '../composables/use-file-handling.svelte';

	interface Props {
		attachedFiles: FileAttachment[];
		/** Files still being read — shown as placeholders where they will land. */
		pendingCount?: number;
		onRemove: (id: string) => void;
		onClearAll: () => void;
		/** The `@N` the caret is on in the message: its card is marked and brought into view. */
		highlighted?: number | null;
		/** What the model will miss in these files, if anything. */
		notices?: string[];
		/** Try a failed upload again. */
		onRetry?: (id: string) => void;
		/** Mark a mentioned task as only referred to, so sending does not move it. */
		onReferenceOnly?: (id: string, referenceOnly: boolean) => void;
	}

	const { attachedFiles, pendingCount = 0, onRemove, onClearAll, highlighted = null, notices = [], onRetry, onReferenceOnly }: Props = $props();

	// Where the tasks among them go once sent, asked again only when they change.
	const noteIds = $derived([...new Set(attachedFiles.flatMap((attachment) => attachment.context?.noteId ?? []))].join(' '));
	$effect(() => watchSendTargets(noteIds ? noteIds.split(' ') : []));

	const totalSize = $derived(attachedFiles.reduce((sum, attachment) => sum + attachment.size, 0));

	// Uploads still going, as one figure for the header.
	const uploading = $derived(attachedFiles.filter((attachment) => attachment.upload && !attachment.upload.failed));
	const uploadPercent = $derived.by(() => {
		const total = uploading.reduce((sum, attachment) => sum + attachment.size, 0);
		if (total === 0) return 0;
		return Math.floor((uploading.reduce((sum, attachment) => sum + (attachment.upload?.loaded ?? 0), 0) / total) * 100);
	});

	function percentOf(attachment: FileAttachment): number {
		if (!attachment.upload || attachment.size === 0) return 0;
		return Math.min(100, Math.floor((attachment.upload.loaded / attachment.size) * 100));
	}

	// The viewer, over every attached file.
	let viewerOpen = $state(false);
	let viewerIndex = $state(0);
	const viewerItems = $derived<ViewerItem[]>(
		attachedFiles.map((attachment, i) => ({
			name: attachment.name,
			mediaType: attachment.mediaType,
			size: attachment.size,
			number: i + 1,
			base64: attachment.base64,
			file: attachment.file,
			blob: attachment.blob,
			folder: attachment.folder?.entries
		}))
	);

	function openViewer(i: number) {
		viewerIndex = i;
		viewerOpen = true;
	}

	// Thumbnails the browser couldn't decode (HEIC outside Safari) show the icon.
	let brokenThumbnails = $state(new Set<string>());

	// --- Sideways scrolling ---
	let scroller = $state<HTMLDivElement>();
	let canScrollLeft = $state(false);
	let canScrollRight = $state(false);

	function updateEdges() {
		const el = scroller;
		if (!el) return;
		canScrollLeft = el.scrollLeft > 1;
		canScrollRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
	}

	// A mouse wheel scrolls the row sideways. Registered by hand: it has to be
	// able to stop the page scrolling, which a passive listener can't.
	$effect(() => {
		const el = scroller;
		if (!el) return;
		const onWheel = (event: WheelEvent) => {
			if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
			if (el.scrollWidth <= el.clientWidth) return;
			event.preventDefault();
			el.scrollLeft += event.deltaY;
		};
		const resize = new ResizeObserver(updateEdges);
		resize.observe(el);
		el.addEventListener('wheel', onWheel, { passive: false });
		return () => {
			el.removeEventListener('wheel', onWheel);
			resize.disconnect();
		};
	});

	// The card the caret's `@N` names scrolls into view.
	$effect(() => {
		const number = highlighted;
		const el = scroller;
		if (!number || !el) return;
		el.querySelector<HTMLElement>(`[data-attachment-number="${number}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
	});

	// A newly attached file scrolls into view at the end of the row.
	let lastCount = 0;
	$effect(() => {
		const count = attachedFiles.length + pendingCount;
		const el = scroller;
		if (el && count > lastCount) {
			requestAnimationFrame(() => {
				el.scrollTo({ left: el.scrollWidth, behavior: 'smooth' });
				updateEdges();
			});
		} else {
			requestAnimationFrame(updateEdges);
		}
		lastCount = count;
	});
</script>

{#if attachedFiles.length > 0 || pendingCount > 0}
	<div class="mb-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50">
		<div class="flex items-center gap-2 px-3 pt-2 text-xs text-slate-500 dark:text-slate-400">
			<span class="min-w-0 truncate">
				{attachedFiles.length} {attachedFiles.length === 1 ? 'file' : 'files'}{#if attachedFiles.length > 0}&nbsp;· {formatFileSize(totalSize)}{/if}{#if pendingCount > 0}&nbsp;· reading {pendingCount}…{/if}{#if uploading.length > 0}&nbsp;· uploading {uploadPercent}%{/if}
				<span class="hidden sm:inline">&nbsp;· type <span class="font-mono text-violet-600 dark:text-violet-400">@</span> to mention one or add more</span>
			</span>
			{#if attachedFiles.length > 1}
				<button
					type="button"
					onclick={onClearAll}
					class="ml-auto shrink-0 inline-flex items-center gap-1 h-6 px-2 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 hover:text-slate-700 dark:hover:text-slate-200 transition-colors"
				>
					<Icon name="lucide:trash-2" class="w-3.5 h-3.5" />
					Clear all
				</button>
			{/if}
		</div>

		{#each notices as notice (notice)}
			<div class="flex items-start gap-1.5 px-3 pt-1.5 text-xs text-amber-700 dark:text-amber-400">
				<Icon name="lucide:triangle-alert" class="w-3.5 h-3.5 mt-px shrink-0" />
				<span class="min-w-0">{notice}</span>
			</div>
		{/each}

		<div class="relative">
			<div
				bind:this={scroller}
				onscroll={updateEdges}
				class="flex gap-2 overflow-x-auto px-2 pt-1.5 pb-2 attachment-row"
				role="list"
				aria-label="Attached files"
			>
				{#each attachedFiles as attachment, i (attachment.id)}
					{@const name = attachment.context ? describeContext(attachment.context) : attachment.name}
					{@const failed = attachment.upload?.failed}
					{@const target = onReferenceOnly ? sendTargetOf(attachment.context?.noteId) : null}
					{@const reference = attachment.context?.referenceOnly === true}
					<div
						role="listitem"
						data-attachment-number={i + 1}
						class="group relative flex items-center shrink-0 {target ? 'w-72' : 'w-48'} h-14 rounded-lg border bg-white dark:bg-slate-900 transition-shadow {highlighted === i + 1
							? 'border-violet-500 ring-2 ring-violet-500/40'
							: failed
								? 'border-red-300 dark:border-red-800'
								: 'border-slate-200 dark:border-slate-700'}"
					>
						<button
							type="button"
							onclick={() => openViewer(i)}
							disabled={!attachment.base64 && !attachment.file && !attachment.blob && !attachment.folder?.entries}
							class="flex items-center gap-2 min-w-0 flex-1 h-full pl-1.5 pr-1 rounded-l-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:cursor-default disabled:hover:bg-transparent text-left"
							title="Preview {name}"
							aria-label="Preview attachment {mentionToken(i + 1)}, {name}"
						>
							<span class="relative flex items-center justify-center w-10 h-10 shrink-0 rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800">
								{#if attachment.type === 'image' && attachment.previewUrl && !brokenThumbnails.has(attachment.id)}
									<img
										src={attachment.previewUrl}
										alt=""
										class="w-full h-full object-cover"
										onerror={() => (brokenThumbnails = new Set(brokenThumbnails).add(attachment.id))}
									/>
								{:else if attachment.context}
									<Icon name={CONTEXT_ICONS[attachment.context.kind]} class="w-5 h-5 text-violet-600 dark:text-violet-400" />
								{:else}
									<Icon name={getAttachmentIcon(attachment.name, attachment.mediaType)} class="w-6 h-6" />
								{/if}
								<span class="absolute top-0 left-0 px-1 rounded-br-md bg-violet-600 text-white text-3xs font-semibold leading-4 tabular-nums">
									{mentionToken(i + 1)}
								</span>
							</span>
							<span class="flex flex-col min-w-0">
								<span class="text-xs font-medium text-slate-700 dark:text-slate-200 truncate">{attachment.context?.label ?? attachment.name}</span>
								{#if failed}
									<span class="text-3xs text-red-600 dark:text-red-400 truncate" title={failed}>Upload failed</span>
								{:else if attachment.upload}
									<span class="text-3xs text-slate-500 dark:text-slate-400 truncate tabular-nums">Uploading {percentOf(attachment)}% · {formatFileSize(attachment.size)}</span>
								{:else}
									<span class="text-3xs text-slate-500 dark:text-slate-400 truncate">
										{#if attachment.context}{sourceNoun(attachment.context)} · {/if}{#if attachment.folder}{attachment.folder.count} {attachment.folder.count === 1 ? 'file' : 'files'} · {/if}{formatFileSize(attachment.size)}
									</span>
								{/if}
							</span>
						</button>
						{#if target}
							<!-- Sending moves this task. Said, and changeable, before it happens. -->
							<button
								type="button"
								onclick={() => onReferenceOnly?.(attachment.id, !reference)}
								aria-pressed={!reference}
								title={reference
									? `Only mentioned: it stays in its column. Click to have it move to ${target}.`
									: `Moves to ${target} when you send. Click to only mention it.`}
								class="flex items-center gap-1 shrink-0 max-w-28 h-6 px-2 rounded-md text-3xs font-medium transition-colors {reference
									? 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
									: 'bg-violet-500/10 text-violet-700 dark:text-violet-300 hover:bg-violet-500/20'}"
							>
								<Icon name={reference ? 'lucide:at-sign' : 'lucide:arrow-right'} class="w-3 h-3 shrink-0" />
								<span class="truncate">{reference ? 'Reference only' : `Moves to ${target}`}</span>
							</button>
						{/if}
						{#if failed && onRetry}
							<button
								type="button"
								onclick={() => onRetry(attachment.id)}
								class="flex items-center justify-center w-7 h-full shrink-0 text-red-500 hover:text-red-700 dark:hover:text-red-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
								title="Upload again: {failed}"
								aria-label="Upload {name} again"
							>
								<Icon name="lucide:rotate-cw" class="w-3.5 h-3.5" />
							</button>
						{/if}
						<button
							type="button"
							onclick={() => onRemove(attachment.id)}
							class="flex items-center justify-center w-8 h-full shrink-0 rounded-r-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
							title={attachment.upload && !failed ? 'Cancel upload' : 'Remove'}
							aria-label="Remove {name}"
						>
							<Icon name="lucide:x" class="w-3.5 h-3.5" />
						</button>
						{#if attachment.upload && !failed}
							<!-- Upload progress along the card's bottom edge -->
							<span class="pointer-events-none absolute left-1 right-1 bottom-0.5 h-0.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
								<span class="block h-full bg-violet-500 transition-[width] duration-200" style="width: {percentOf(attachment)}%"></span>
							</span>
						{/if}
					</div>
				{/each}
				{#each { length: pendingCount } as _, i (i)}
					<div
						role="listitem"
						class="flex items-center gap-2 shrink-0 w-48 h-14 px-1.5 rounded-lg border border-dashed border-slate-300 dark:border-slate-600 bg-white/60 dark:bg-slate-900/60"
						aria-label="Reading a file"
					>
						<span class="flex items-center justify-center w-10 h-10 rounded-md bg-slate-100 dark:bg-slate-800">
							<Icon name="lucide:loader-circle" class="w-4 h-4 text-violet-500 animate-spin" />
						</span>
						<span class="text-xs text-slate-500">Reading…</span>
					</div>
				{/each}
			</div>

			<!-- Fades say there is more to either side -->
			{#if canScrollLeft}
				<div class="pointer-events-none absolute inset-y-0 left-0 w-6 rounded-bl-xl bg-gradient-to-r from-slate-50 dark:from-slate-800 to-transparent"></div>
			{/if}
			{#if canScrollRight}
				<div class="pointer-events-none absolute inset-y-0 right-0 w-6 rounded-br-xl bg-gradient-to-l from-slate-50 dark:from-slate-800 to-transparent"></div>
			{/if}
		</div>
	</div>
{/if}

<Lightbox bind:isOpen={viewerOpen} bind:index={viewerIndex} items={viewerItems} onClose={() => (viewerOpen = false)} />

<style>
	.attachment-row {
		scrollbar-width: thin;
		overscroll-behavior-x: contain;
	}
</style>

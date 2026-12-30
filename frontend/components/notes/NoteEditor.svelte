<script lang="ts">
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import {
		notesState,
		currentNote,
		requestDeleteNotes,
		moveNotes,
		noteTitle,
		setNoteDetails,
		queueNoteSave,
		flushNoteSave,
		uploadNoteImage,
		deleteNoteImage,
		resolveNoteImageUrl
	} from '$frontend/stores/features/notes.svelte';
	import { openRowMenu } from '$frontend/stores/ui/row-menu.svelte';
	import { attempt, noteActions, sendToChat, setColumn } from '$frontend/services/notes/note-actions';
	import { NOTE_PRIORITIES, PRIORITY_LABELS } from '$shared/utils/note-tasks';
	import type { NotePriority } from '$shared/types/database/schema';
	import { noteDrag } from './note-drag.svelte';
	import NoteChats from './NoteChats.svelte';
	import NoteToolbar from './NoteToolbar.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import ContextMenu, { type ContextMenuEntry } from '$frontend/components/common/overlay/ContextMenu.svelte';
	import Lightbox, { type ViewerItem } from '$frontend/components/common/overlay/Lightbox.svelte';
	import { clipboardBlocker, copyImage, saveImageToDevice } from '$frontend/utils/image-clipboard';
	import { isImageItem, isReachable, uniqueItemNames, type ClipItem, type ClipPayload } from '$frontend/utils/rich-clipboard';
	import {
		buildNotePayload,
		copyClipPayload,
		htmlToMarkdown,
		loadClipItem,
		readClipboard,
		writeClipboard
	} from '$frontend/utils/rich-clipboard-dom';
	import { debug } from '$shared/utils/logger';
	import { mentionNoteSelection } from '$frontend/services/chat/mentions';
	import MentionSelectionButton from '$frontend/components/common/editor/MentionSelectionButton.svelte';
	import { isMentionKeyCombo } from '$frontend/utils/platform';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { untrack } from 'svelte';
	import { formatRelativeTime } from '$frontend/utils/format';
	import DOMPurify from 'dompurify';

	let title = $state('');
	let content = $state('');
	// Kept only so the note-switch effect can refuse to swap the editor out from
	// under a write that is still in the air.
	const isSaving = $derived(notesState.saveStatus === 'saving');
	let isDragging = $state(false);
	let editorEl: HTMLDivElement | null = $state(null);
	let editorWrapperEl: HTMLDivElement | null = $state(null);
	let fileInputEl: HTMLInputElement | null = $state(null);

	interface PendingImage {
		id: string;
		file: File;
		name: string;
		previewUrl: string;
		size: number;
	}

	let pendingImages: PendingImage[] = $state([]);

	// In-flight background uploads keyed by pending image id.
	const pendingUploads = new Map<string, Promise<void>>();

	const selectedNote = $derived(currentNote.value);

	const SANITIZE_ADD_TAGS = ['u'];
	const SANITIZE_ADD_ATTR = ['data-pending-id', 'data-image-id'];
	const PERM_IMAGE_RE = /\/api\/notes\/images\/([A-Za-z0-9-]+)/;

	function sanitizeHtml(dirty: string): string {
		return DOMPurify.sanitize(dirty || '', {
			ADD_TAGS: SANITIZE_ADD_TAGS,
			ADD_ATTR: SANITIZE_ADD_ATTR,
			ALLOW_DATA_ATTR: true
		});
	}

	function escapeAttr(value: string): string {
		return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
	}

	/**
	 * Convert display HTML into persistable HTML.
	 *
	 * On screen an attachment is a `blob:` object URL, because the bytes are
	 * fetched with an auth header rather than addressed by a credential-bearing
	 * URL. Those URLs die with the tab, so `data-image-id` — not `src` — is the
	 * identity that gets written back as a stable `/api/notes/images/<id>` path.
	 * An image still waiting to upload has no id yet and must not be persisted.
	 */
	function toStoredHtml(displayHtml: string): string {
		const host = document.createElement('div');
		host.innerHTML = sanitizeHtml(displayHtml);
		for (const node of host.querySelectorAll('img')) {
			const el = node as HTMLImageElement;
			if (el.getAttribute('data-pending-id')) {
				el.remove();
				continue;
			}
			const id = el.getAttribute('data-image-id') || (el.getAttribute('src') || '').match(PERM_IMAGE_RE)?.[1];
			if (!id) {
				el.remove();
				continue;
			}
			el.setAttribute('data-image-id', id);
			el.setAttribute('src', `/api/notes/images/${id}`);
			// Screen-only state must not travel with the note: the selection ring
			// would come back on every device, and the hint was editor chrome.
			el.classList.remove('ring-2', 'ring-violet-500');
			if (!el.getAttribute('class')) el.removeAttribute('class');
			el.removeAttribute('title');
			el.removeAttribute('data-clip-ref');
		}
		return host.innerHTML;
	}

	/**
	 * Convert stored HTML into display HTML.
	 *
	 * Drops `blob:`/`data:` references a previous session left behind (they point
	 * at nothing now) and normalises every attachment to its `data-image-id`.
	 * The bytes arrive afterwards through `attachImageBlobs`, which needs the
	 * nodes to be in the document first.
	 */
	function hydrateToDisplay(storedHtml: string): string {
		const host = document.createElement('div');
		host.innerHTML = sanitizeHtml(storedHtml);
		for (const node of host.querySelectorAll('img')) {
			const el = node as HTMLImageElement;
			const src = el.getAttribute('src') || '';
			const id = el.getAttribute('data-image-id') || src.match(PERM_IMAGE_RE)?.[1];
			if (!id) {
				el.remove();
				continue;
			}
			el.setAttribute('data-image-id', id);
			el.removeAttribute('src');
			// Pictures used to be blocks, always on a line of their own. Inline
			// now, they share a line with words or another picture; one alone on
			// its line looks as it did.
			if (el.style.display === 'block') {
				el.style.display = 'inline-block';
				el.style.verticalAlign = 'bottom';
			}
		}
		return host.innerHTML;
	}

	/**
	 * Swap each attachment placeholder for its fetched object URL.
	 *
	 * Runs after the HTML is in the DOM and is generation-guarded by the note id:
	 * a slow image belonging to a note the user has already navigated away from
	 * must not paint into the editor showing a different note.
	 */
	async function attachImageBlobs(el: HTMLDivElement, noteId: string | null): Promise<void> {
		const targets = Array.from(el.querySelectorAll('img[data-image-id]')) as HTMLImageElement[];
		await Promise.all(
			targets.map(async (img) => {
				const id = img.getAttribute('data-image-id');
				if (!id || img.src.startsWith('blob:')) return;
				const url = await resolveNoteImageUrl(id);
				if (!url || lastNoteId !== noteId || !el.contains(img)) return;
				img.src = url;
			})
		);
	}

	let lastNoteId: string | null = null;
	// Sync editor DOM only when switching notes (keyed by id). Never clobber
	// the editor on unrelated store updates (e.g. background image uploads)
	// or while a save is in progress.
	$effect(() => {
		const note = selectedNote;
		const el = editorEl;
		const saving = isSaving;
		const noteId = note?.id ?? null;
		if (saving) return;
		if (noteId === lastNoteId) return;
		// The editor element only exists while a note is selected, so on the run
		// that first sees a new note `bind:this` has not fired yet. Claiming the
		// note as synced here would make the next run (the one that does have the
		// element) exit on the id check, leaving the note's content unpainted.
		if (noteId !== null && !el) return;
		lastNoteId = noteId;
		untrack(() => {
			if (note) {
				title = note.title ?? '';
				content = note.content ?? '';
			} else {
				title = '';
				content = '';
			}
			if (pendingImages.length > 0) {
				for (const p of pendingImages) URL.revokeObjectURL(p.previewUrl);
				pendingImages = [];
			}
			pendingUploads.clear();
			if (el) {
				const shown = hydrateToDisplay(note?.content ?? '');
				if (el.innerHTML !== shown) el.innerHTML = shown;
				void attachImageBlobs(el, noteId);
			}
		});
	});

	// Clear the image selection on a click anywhere else — except the image's
	// own ⋯ button and its menu, which act on that selection.
	$effect(() => {
		const wrapper = editorWrapperEl;
		if (!wrapper) return;
		const handler = (e: MouseEvent) => {
			const target = e.target as Element | null;
			if (wrapper.contains(target) || target?.closest?.('[role="menu"]')) return;
			clearImageSelection();
		};
		document.addEventListener('click', handler);
		return () => document.removeEventListener('click', handler);
	});

	$effect(() => {
		const el = editorEl;
		if (!el) return;
		const reposition = () => updateImageOverlayPos();
		el.addEventListener('scroll', reposition, { passive: true });
		window.addEventListener('resize', reposition);
		return () => {
			el.removeEventListener('scroll', reposition);
			window.removeEventListener('resize', reposition);
		};
	});

	// Keep content in sync when user types in contenteditable
	function handleEditorInput(e?: Event): void {
		if ((e as InputEvent | undefined)?.inputType === 'insertParagraph') uncheckNewItem();
		tidyChecklists();
		if (editorEl) content = editorEl.innerHTML;
		updateImageOverlayPos();
		scheduleSave();
	}

	const MAX_IMAGE_SIZE = 10 * 1024 * 1024;
	const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

	const isTouch =
		typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;

	let selectedImageEl: HTMLImageElement | null = $state(null);
	let selectedImagePendingId: string | null = $state(null);
	let selectedImageId: string | null = $state(null);
	/**
	 * Where to float the image's ⋯ button, relative to the editor's wrapper.
	 *
	 * It has to be an overlay rather than a node next to the image: anything
	 * inserted inside the contenteditable becomes part of the note's HTML and
	 * would be saved along with it. Null while nothing is selected, or while the
	 * selected image is scrolled out of view.
	 */
	let imageOverlayPos: { x: number; y: number } | null = $state(null);

	function updateImageOverlayPos(): void {
		const wrapper = editorWrapperEl;
		if (!selectedImageEl || !wrapper) {
			imageOverlayPos = null;
			return;
		}
		const wrapperRect = wrapper.getBoundingClientRect();
		const imgRect = selectedImageEl.getBoundingClientRect();
		const top = imgRect.top - wrapperRect.top;
		if (imgRect.bottom < wrapperRect.top || imgRect.top > wrapperRect.bottom) {
			imageOverlayPos = null;
			return;
		}
		// Bigger on a touchscreen: it is the way in to the menu there.
		const size = isTouch ? 36 : 26;
		imageOverlayPos = { x: imgRect.right - wrapperRect.left - size - 6, y: top + 6 };
	}

	function clearImageSelection(): void {
		if (selectedImageEl) selectedImageEl.classList.remove('ring-2', 'ring-violet-500');
		selectedImageEl = null;
		selectedImagePendingId = null;
		selectedImageId = null;
		imageOverlayPos = null;
	}

	/**
	 * Mark an image as the selection target.
	 *
	 * Identity comes from the data attributes only: an uploaded attachment is
	 * displayed as an object URL, so nothing about the image id can be read back
	 * out of `src`.
	 */
	function selectImage(img: HTMLImageElement): void {
		if (selectedImageEl) selectedImageEl.classList.remove('ring-2', 'ring-violet-500');
		selectedImageEl = img;
		img.classList.add('ring-2', 'ring-violet-500');
		selectedImagePendingId = img.getAttribute('data-pending-id');
		selectedImageId = img.getAttribute('data-image-id');
		updateImageOverlayPos();
	}

	// ── Image size ────────────────────────────────────────────────

	type ImageSize = 'small' | 'medium' | 'large' | 'full' | 'original';

	const IMAGE_SIZES: { id: ImageSize; label: string }[] = [
		{ id: 'small', label: 'Small — 200px' },
		{ id: 'medium', label: 'Medium — 400px' },
		{ id: 'large', label: 'Large — 600px' },
		{ id: 'full', label: 'Full width' },
		{ id: 'original', label: 'Original size' }
	];

	function isImageSize(value: string | null): value is ImageSize {
		return IMAGE_SIZES.some((size) => size.id === value);
	}

	/** An image inserted before sizes were recorded is at the default, medium. */
	function sizeOf(img: HTMLImageElement): ImageSize {
		const size = img.getAttribute('data-size');
		return isImageSize(size) ? size : 'medium';
	}

	/**
	 * Resize an image.
	 *
	 * Every property the insert style sets is set again here. Leaving the
	 * insert's `max-height: 380px` in place made Large, Full and Original widen
	 * the box while the picture inside stayed 380px tall. Widths are capped at
	 * the editor's width so a phone does not scroll sideways.
	 */
	function applyImageSize(img: HTMLImageElement, size: ImageSize): void {
		img.style.height = 'auto';
		img.style.maxHeight = size === 'medium' ? '380px' : 'none';
		switch (size) {
			case 'small':
				img.style.width = '200px';
				img.style.maxWidth = '100%';
				break;
			case 'medium':
				img.style.width = 'auto';
				img.style.maxWidth = 'min(400px, 100%)';
				break;
			case 'large':
				img.style.width = 'auto';
				img.style.maxWidth = 'min(600px, 100%)';
				break;
			case 'full':
				img.style.width = '100%';
				img.style.maxWidth = '100%';
				break;
			case 'original':
				img.style.width = 'auto';
				img.style.maxWidth = '100%';
				break;
		}
		img.setAttribute('data-size', size);
		if (editorEl) content = editorEl.innerHTML;
		updateImageOverlayPos();
		scheduleSave();
	}

	// ── Mention in chat ───────────────────────────────────────────
	// Selected text offers itself to the chat the way a selection does
	// everywhere: the button over the editor, and ⌘⇧M / Ctrl+Shift+M.

	let hasTextSelection = $state(false);

	/** The selection when it is text inside this note, else null. */
	function noteSelectionRange(): Range | null {
		const selection = window.getSelection();
		if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !editorEl) return null;
		const range = selection.getRangeAt(0);
		if (!editorEl.contains(range.commonAncestorContainer) || !selection.toString().trim()) return null;
		return range;
	}

	$effect(() => {
		const update = () => (hasTextSelection = noteSelectionRange() !== null);
		document.addEventListener('selectionchange', update);
		return () => document.removeEventListener('selectionchange', update);
	});

	function mentionSelectedText(): void {
		const range = noteSelectionRange();
		if (!range) return;
		const markdown = htmlToMarkdown(range.cloneContents()).trim() || range.toString();
		const noteTitle = title.trim() || 'Untitled note';
		if (mentionNoteSelection({ title: noteTitle, markdown, noteId: selectedNote?.id, task: !!selectedNote?.status })) {
			window.getSelection()?.removeAllRanges();
		}
	}

	// ── Image menu ────────────────────────────────────────────────

	let imageMenu: { x: number; y: number; target: HTMLImageElement; size: ImageSize } | null = $state(null);

	const imageMenuItems = $derived<ContextMenuEntry[]>(
		imageMenu
			? [
					{ id: 'copy', label: 'Copy image', icon: 'lucide:copy' },
					{ id: 'save', label: isTouch ? 'Save image' : 'Download image', icon: 'lucide:download' },
					{ id: 'open', label: 'Open', icon: 'lucide:maximize-2' },
					{ type: 'separator' },
					{ type: 'label', label: 'Size' },
					...IMAGE_SIZES.map((size) => ({
						id: `size:${size.id}`,
						label: size.label,
						checked: imageMenu?.size === size.id
					})),
					{ type: 'separator' },
					{ id: 'delete', label: 'Delete image', icon: 'lucide:trash-2', danger: true }
				]
			: []
	);

	function openImageMenu(img: HTMLImageElement, x: number, y: number): void {
		selectImage(img);
		imageMenu = { x, y, target: img, size: sizeOf(img) };
	}

	function closeImageMenu(): void {
		imageMenu = null;
	}

	function handleImageContextMenu(e: MouseEvent): void {
		const target = e.target as HTMLElement;
		if (target.tagName === 'IMG' && editorEl?.contains(target)) {
			e.preventDefault();
			// Android raises this for a long-press too; the press timer must not
			// open the same menu a second time, nor the tap that ends it close it.
			if (longPress) {
				cancelLongPress();
				suppressNextClick = true;
			}
			openImageMenu(target as HTMLImageElement, e.clientX, e.clientY);
		}
	}

	/** Open from the ⋯ button, hanging off its corner. */
	function openImageMenuFromButton(e: MouseEvent): void {
		if (!selectedImageEl) return;
		const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
		openImageMenu(selectedImageEl, rect.right, rect.bottom + 4);
	}

	function handleImageMenuSelect(id: string): void {
		// Taken now: the menu closes as soon as this returns.
		const img = imageMenu?.target;
		if (!img || !editorEl?.contains(img)) return;

		if (id.startsWith('size:')) {
			const size = id.slice('size:'.length);
			if (isImageSize(size)) applyImageSize(img, size);
			return;
		}
		switch (id) {
			case 'copy':
				void copyImageElement(img);
				break;
			case 'save':
				void saveImageElement(img);
				break;
			case 'open':
				void openImageViewer(img);
				break;
			case 'delete':
				deleteImageElement(img);
				break;
		}
	}

	// ── Touch: long-press opens the menu ──────────────────────────
	// iOS never raises `contextmenu` for a long-press, and its own callout
	// (disabled in the styles below) only offers to save the blob URL.

	const LONG_PRESS_MS = 500;
	const LONG_PRESS_SLOP = 8;

	let longPress: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | null = null;
	let suppressNextClick = false;
	let lastPointerType = 'mouse';

	function cancelLongPress(): void {
		if (longPress) clearTimeout(longPress.timer);
		longPress = null;
	}

	function handleEditorPointerDown(e: PointerEvent): void {
		lastPointerType = e.pointerType;
		suppressNextClick = false;
		cancelLongPress();
		const target = e.target as HTMLElement;
		if (e.pointerType !== 'touch' || target.tagName !== 'IMG' || !editorEl?.contains(target)) return;
		const { clientX: x, clientY: y } = e;
		longPress = {
			x,
			y,
			timer: setTimeout(() => {
				longPress = null;
				suppressNextClick = true;
				navigator.vibrate?.(10);
				openImageMenu(target as HTMLImageElement, x, y);
			}, LONG_PRESS_MS)
		};
	}

	function handleEditorPointerMove(e: PointerEvent): void {
		if (!longPress) return;
		if (Math.hypot(e.clientX - longPress.x, e.clientY - longPress.y) > LONG_PRESS_SLOP) cancelLongPress();
	}

	/**
	 * A tap on an image selects it without putting the caret in the editor —
	 * on a phone the caret raises the keyboard over the image just tapped.
	 * Touch only: with a mouse the press is also how an image is dragged.
	 */
	function handleEditorMouseDown(e: MouseEvent): void {
		// Ticking a box is not placing the caret, nor a reason for the keyboard.
		if (checkboxAt(e)) e.preventDefault();
		if (lastPointerType === 'touch' && (e.target as HTMLElement).tagName === 'IMG') e.preventDefault();
	}

	function handleEditorClick(e: MouseEvent): void {
		const target = e.target as HTMLElement;
		if (suppressNextClick) {
			suppressNextClick = false;
			e.preventDefault();
			return;
		}
		const checkbox = checkboxAt(e);
		if (checkbox && target.tagName !== 'IMG') {
			e.preventDefault();
			checkbox.setAttribute('data-checked', checkbox.getAttribute('data-checked') === 'true' ? 'false' : 'true');
			handleEditorInput();
			return;
		}
		if (target.tagName === 'IMG') {
			e.preventDefault();
			selectImage(target as HTMLImageElement);
		} else {
			clearImageSelection();
		}
	}

	// ── Image actions ─────────────────────────────────────────────

	/** A one-image payload, for loading its bytes the way a paste would. */
	function payloadOfImage(img: HTMLImageElement): ClipPayload {
		const fragment = document.createDocumentFragment();
		fragment.appendChild(img.cloneNode(true));
		return buildNotePayload(fragment);
	}

	async function imageFile(img: HTMLImageElement): Promise<File> {
		const [image] = payloadOfImage(img).items;
		const file = image ? await loadClipItem(image, image.name) : null;
		if (!file) throw new Error('The image could not be read');
		return file;
	}

	/**
	 * Copy an image as a picture any app can paste.
	 *
	 * Where the page is not allowed to write images (plain HTTP on a network
	 * address) it still goes on the clipboard in Clopen's own format, so a
	 * chat or another note can take it — only other apps cannot.
	 */
	async function copyImageElement(img: HTMLImageElement): Promise<void> {
		if (clipboardBlocker()) {
			const copied = copyClipPayload(payloadOfImage(img));
			addNotification(
				copied
					? {
							type: 'info',
							title: 'Image copied for Clopen',
							message: 'Paste it into a chat or a note. Other apps need Clopen over HTTPS.',
							duration: 4000
						}
					: { type: 'error', title: 'Could not copy the image', message: clipboardBlocker() ?? '', duration: 4000 }
			);
			return;
		}
		try {
			// Called before anything is awaited: the write has to start inside the click.
			await copyImage(imageFile(img));
			addNotification({ type: 'success', title: 'Image copied', message: 'Ready to paste', duration: 2000 });
		} catch (error) {
			debug.error('notes', 'Copy image failed:', error);
			addNotification({
				type: 'error',
				title: 'Could not copy the image',
				message: error instanceof Error ? error.message : String(error),
				duration: 4000
			});
		}
	}

	async function saveImageElement(img: HTMLImageElement): Promise<void> {
		try {
			const file = await imageFile(img);
			await saveImageToDevice(file, file.name);
		} catch (error) {
			debug.error('notes', 'Save image failed:', error);
			addNotification({
				type: 'error',
				title: 'Could not save the image',
				message: error instanceof Error ? error.message : String(error),
				duration: 4000
			});
		}
	}

	let viewerOpen = $state(false);
	let viewerItems = $state<ViewerItem[]>([]);

	function blobToBase64(blob: Blob): Promise<string> {
		return new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(blob);
		});
	}

	async function openImageViewer(img: HTMLImageElement): Promise<void> {
		try {
			const file = await imageFile(img);
			viewerItems = [{ name: file.name, mediaType: file.type, size: file.size, base64: await blobToBase64(file) }];
			viewerOpen = true;
		} catch (error) {
			debug.error('notes', 'Open image failed:', error);
			addNotification({ type: 'error', title: 'Could not open the image', message: String(error), duration: 3000 });
		}
	}

	function closeImageViewer(): void {
		viewerOpen = false;
		viewerItems = [];
	}

	// Escape belongs to the viewer while it is open. The Notes modal listens on
	// the window too, and would otherwise close along with it.
	$effect(() => {
		if (!viewerOpen) return;
		const onKeydown = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			event.preventDefault();
			event.stopPropagation();
			closeImageViewer();
		};
		window.addEventListener('keydown', onKeydown, true);
		return () => window.removeEventListener('keydown', onKeydown, true);
	});

	/** Copy the whole note — title, text and every image. */
	function copyWholeNote(): void {
		if (!editorEl) return;
		const copied = copyClipPayload(buildNotePayload(editorEl, title.trim() || null));
		addNotification(
			copied
				? { type: 'success', title: 'Note copied', message: 'Paste it into a chat to attach it with its images', duration: 2500 }
				: { type: 'error', title: 'Could not copy the note', message: 'The browser refused the clipboard', duration: 3000 }
		);
	}

	// ── Clipboard ─────────────────────────────────────────────────

	/**
	 * Copy or cut a selection with its images.
	 *
	 * The browser's own copy carries the images as `blob:` URLs only this page
	 * can read, so pasted anywhere else they were simply gone. The payload says
	 * which attachment each one is.
	 */
	function handleCopyOrCut(e: ClipboardEvent): void {
		if (!editorEl || !e.clipboardData) return;
		const selection = window.getSelection();
		const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
		if (!range || range.collapsed || !editorEl.contains(range.commonAncestorContainer)) return;
		e.preventDefault();
		writeClipboard(e.clipboardData, buildNotePayload(range.cloneContents()));
		if (e.type === 'cut') {
			// Through execCommand so the cut stays undoable.
			document.execCommand('delete');
			handleEditorInput();
		}
	}

	function handleEditorKeydown(e: KeyboardEvent): void {
		if (isMentionKeyCombo(e) && hasTextSelection) {
			e.preventDefault();
			mentionSelectedText();
			return;
		}
		if ((e.key === 'Delete' || e.key === 'Backspace') && selectedImageEl) {
			e.preventDefault();
			handleDeleteSelectedImage();
		} else if (e.key === 'Escape') {
			clearImageSelection();
		} else if (
			selectedImageEl &&
			(e.metaKey || e.ctrlKey) &&
			!e.altKey &&
			!e.shiftKey &&
			e.key.toLowerCase() === 'c' &&
			(window.getSelection()?.isCollapsed ?? true)
		) {
			// The selected image is a ring, not a DOM selection, so the browser
			// would copy nothing.
			e.preventDefault();
			void copyImageElement(selectedImageEl);
		}
	}

	function deleteImageElement(img: HTMLImageElement): void {
		const pendingId = img.getAttribute('data-pending-id');
		const imageId = img.getAttribute('data-image-id');
		if (pendingId) {
			removePending(pendingId);
		} else if (imageId) {
			void handleDeleteImage(imageId);
		} else {
			img.remove();
			if (editorEl) content = editorEl.innerHTML;
			scheduleSave();
		}
		if (selectedImageEl === img) clearImageSelection();
		if (imageMenu?.target === img) closeImageMenu();
	}

	function handleDeleteSelectedImage(): void {
		if (selectedImageEl) deleteImageElement(selectedImageEl);
	}

	// Inline, so a picture sits in the line beside words or another picture —
	// a line of its own only when it is alone on it or too wide to share.
	const IMAGE_STYLE =
		'max-width:min(400px,100%);width:auto;height:auto;max-height:380px;object-fit:contain;display:inline-block;vertical-align:bottom;border-radius:6px;margin:4px 2px;cursor:pointer;';

	/** Put the caret at the end of the note when it is not in the note already. */
	function ensureCaretInEditor(): void {
		if (!editorEl) return;
		const selection = window.getSelection();
		if (selection && selection.rangeCount > 0 && editorEl.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
		const range = document.createRange();
		range.selectNodeContents(editorEl);
		range.collapse(false);
		selection?.removeAllRanges();
		selection?.addRange(range);
	}

	function insertHtmlAtCursor(html: string): void {
		if (!editorEl) {
			content = content + `<p>${html}</p>`;
			return;
		}
		editorEl.focus();
		// The caret stays where the user put it; with none in the note yet, the
		// insert goes at the end instead of before everything.
		ensureCaretInEditor();
		try {
			document.execCommand('insertHTML', false, html);
			content = editorEl.innerHTML;
		} catch {
			editorEl.innerHTML += html;
			content = editorEl.innerHTML;
		}
	}

	function insertImageAtCursor(previewUrl: string, pendingId: string, fileName: string): void {
		// A file name is user data and reaches every device through the saved
		// note, so it is escaped before it becomes an attribute value.
		insertHtmlAtCursor(
			`<img src="${previewUrl}" data-pending-id="${pendingId}" data-size="medium" alt="${escapeAttr(fileName)}" style="${IMAGE_STYLE}" />`
		);
		// The caret is left right after the picture, so typing goes on beside it.
	}

	async function uploadPending(pendingId: string, noteId: string): Promise<void> {
		const running = pendingUploads.get(pendingId);
		if (running) return running;
		const item = pendingImages.find((p) => p.id === pendingId);
		if (!item) return;
		const task = (async (): Promise<void> => {
			const { image } = await uploadNoteImage(noteId, item.file);
			const img = editorEl?.querySelector(`img[data-pending-id="${pendingId}"]`) as HTMLImageElement | null;
			let swapped = false;
			if (img) {
				// Take the canonical id first: the note must be persistable even if
				// re-fetching the stored copy fails, and the local preview still
				// shows the right pixels until it arrives.
				img.removeAttribute('data-pending-id');
				img.setAttribute('data-image-id', image.id);
				if (selectedImageEl === img) {
					selectedImagePendingId = null;
					selectedImageId = image.id;
				}
				content = toStoredHtml(editorEl?.innerHTML ?? '');
				scheduleSave();
				const url = await resolveNoteImageUrl(image.id);
				if (url) {
					img.src = url;
					swapped = true;
				}
			}
			// Revoking the local preview while it is still the element's `src`
			// would turn a successful upload into a broken image on screen.
			if (swapped || !img) URL.revokeObjectURL(item.previewUrl);
			pendingImages = pendingImages.filter((p) => p.id !== pendingId);
		})();
		pendingUploads.set(pendingId, task);
		try {
			await task;
		} finally {
			pendingUploads.delete(pendingId);
		}
	}

	/** Hold a file as a pending image; the caller puts it in the editor. */
	function addPending(file: File): PendingImage {
		const pending: PendingImage = {
			id: crypto.randomUUID(),
			file,
			name: file.name,
			previewUrl: URL.createObjectURL(file),
			size: file.size
		};
		pendingImages = [...pendingImages, pending];
		return pending;
	}

	/**
	 * Upload immediately in the background so the editor swaps the temporary
	 * blob preview for a permanent URL without waiting for anything.
	 */
	function startUpload(pending: PendingImage, noteId: string | null): void {
		if (!noteId) return;
		void uploadPending(pending.id, noteId).catch((error) => {
			debug.error('notes', 'Image upload failed:', error);
			const reason = error instanceof Error && error.message ? `: ${error.message}` : '';
			addNotification({ type: 'error', title: 'Could not upload', message: `${pending.name}${reason}`, duration: 4000 });
		});
	}

	async function processFiles(files: FileList | File[]): Promise<void> {
		const arr = Array.from(files);
		const targetNoteId = selectedNote?.id ?? null;
		for (const file of arr) {
			if (file.size > MAX_IMAGE_SIZE) {
				addNotification({ type: 'error', title: 'File too large', message: `${file.name} exceeds 10MB`, duration: 3000 });
				continue;
			}
			if (!ALLOWED_TYPES.has(file.type)) {
				addNotification({ type: 'error', title: 'File type not supported', message: `${file.name} is not supported (jpg/png/gif/webp only)`, duration: 3000 });
				continue;
			}
			const pending = addPending(file);
			insertImageAtCursor(pending.previewUrl, pending.id, file.name);
			startUpload(pending, targetNoteId);
		}
	}

	/**
	 * Paste what Clopen copied — a note, a chat message, the chat box — with
	 * its images.
	 *
	 * The images are this note's own copies, not references to the source's:
	 * each is fetched and uploaded again, so deleting either note never takes
	 * a picture out of the other one. A note keeps pictures only: any other
	 * file stays in the text by its name.
	 */
	async function pasteClipPayload(payload: ClipPayload): Promise<void> {
		const targetNoteId = selectedNote?.id ?? null;
		const names = uniqueItemNames(payload.items);
		const images = payload.items.filter((item) => isImageItem(item) && isReachable(item));
		const files = new Map<string, File | null>(
			await Promise.all(
				images.map(async (image: ClipItem) => [image.ref, await loadClipItem(image, names.get(image.ref) ?? image.name)] as const)
			)
		);
		if (selectedNote?.id !== targetNoteId) return;

		const host = document.createElement('div');
		host.innerHTML = sanitizeHtml(payload.html);
		const added: PendingImage[] = [];
		let missing = 0;
		for (const node of Array.from(host.querySelectorAll('img'))) {
			const img = node as HTMLImageElement;
			const file = files.get(img.getAttribute('data-clip-ref') ?? '');
			if (!file || file.size > MAX_IMAGE_SIZE || !ALLOWED_TYPES.has(file.type)) {
				if (img.getAttribute('data-clip-ref')) missing++;
				img.remove();
				continue;
			}
			const pending = addPending(file);
			added.push(pending);
			img.removeAttribute('data-clip-ref');
			img.removeAttribute('data-image-id');
			img.setAttribute('data-pending-id', pending.id);
			img.setAttribute('src', pending.previewUrl);
			if (!img.getAttribute('style')) img.setAttribute('style', IMAGE_STYLE);
			if (!img.getAttribute('data-size')) img.setAttribute('data-size', 'medium');
		}

		insertHtmlAtCursor(host.innerHTML);
		for (const pending of added) startUpload(pending, targetNoteId);
		scheduleSave();
		if (missing > 0) {
			addNotification({
				type: 'error',
				title: 'Some images were not pasted',
				message: `${missing} image${missing === 1 ? '' : 's'} could not be read`,
				duration: 4000
			});
		}
		const others = payload.items.filter((item) => !isImageItem(item)).length;
		if (others > 0) {
			addNotification({
				type: 'info',
				title: 'Only images go into a note',
				message: `${others} other file${others === 1 ? ' is' : 's are'} named in the text instead`,
				duration: 4000
			});
		}
	}

	function removePending(id: string): void {
		const item = pendingImages.find((p) => p.id === id);
		if (item) URL.revokeObjectURL(item.previewUrl);
		pendingImages = pendingImages.filter((p) => p.id !== id);
		if (editorEl) {
			const img = editorEl.querySelector(`img[data-pending-id="${id}"]`) as HTMLImageElement | null;
			if (img) img.remove();
			content = editorEl.innerHTML;
			scheduleSave();
		}
	}

	function handleDragOver(e: DragEvent): void {
		e.preventDefault();
		// A note dragged from the list passes over here; it is not a file to attach.
		isDragging = noteDrag.kind === null;
	}
	function handleDragLeave(e: DragEvent): void {
		e.preventDefault();
		isDragging = false;
	}
	async function handleDrop(e: DragEvent): Promise<void> {
		e.preventDefault();
		isDragging = false;
		if (e.dataTransfer?.files?.length) await processFiles(e.dataTransfer.files);
	}
	async function handlePaste(e: ClipboardEvent): Promise<void> {
		const clip = readClipboard(e.clipboardData);
		if (clip) {
			e.preventDefault();
			await pasteClipPayload(clip);
			return;
		}
		const items = e.clipboardData?.items;
		if (!items) return;
		const files: File[] = [];
		for (let i = 0; i < items.length; i++) {
			if (items[i].kind === 'file') {
				const f = items[i].getAsFile();
				if (f) files.push(f);
			}
		}
		if (files.length > 0) {
			e.preventDefault();
			await processFiles(files);
		}
	}
	function handleFileInputChange(e: Event): void {
		const input = e.target as HTMLInputElement;
		if (input.files?.length) void processFiles(input.files);
		input.value = '';
	}

	/**
	 * Hand the current title and body to the store's debounced writer.
	 *
	 * Called on every edit. The store coalesces the burst into one request and
	 * flushes on blur, note switch and unload, so there is nothing for the user
	 * to press and nothing to lose by closing the panel mid-sentence.
	 */
	function scheduleSave(): void {
		const noteId = selectedNote?.id;
		if (!noteId) return;
		queueNoteSave(noteId, {
			title: title.trim() || null,
			content: toStoredHtml(editorEl ? editorEl.innerHTML : content)
		});
	}

	async function handleDeleteImage(imageId: string): Promise<void> {
		if (!selectedNote) return;
		try {
			await deleteNoteImage(imageId, selectedNote.id);
			if (editorEl) {
				const img = editorEl.querySelector(`img[data-image-id="${imageId}"]`) as HTMLImageElement | null;
				if (img) img.remove();
				content = toStoredHtml(editorEl.innerHTML);
				scheduleSave();
			}
		} catch (error) {
			addNotification({ type: 'error', title: 'Could not delete the image', message: String(error), duration: 3000 });
		}
	}

	const FIELD =
		'h-7 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-800 dark:text-slate-100 outline-none focus:border-violet-500';

	function setDetails(patch: { priority?: NotePriority; dueDate?: string | null }): void {
		const id = selectedNote?.id;
		if (id) void attempt(() => setNoteDetails([id], patch), 'Could not change the task');
	}

	const NEW_COLLECTION = 'new';

	function moveToColumn(columnId: string): void {
		const column = notesState.columns.find((c) => c.id === columnId);
		if (selectedNote && column) void setColumn([selectedNote], column);
	}

	function moveToCollection(select: HTMLSelectElement): void {
		const id = selectedNote?.id;
		if (!id) return;
		const collectionId = select.value;
		if (collectionId === NEW_COLLECTION) {
			// Until it is named the task is where it was, and the list should say so.
			select.value = selectedNote?.collection_id ?? '';
			notesState.newCollection = { noteIds: [id] };
			return;
		}
		void attempt(() => moveNotes({ ids: [id], collectionId }), 'Could not move');
	}

	function openNoteMenu(event: MouseEvent): void {
		if (!selectedNote) return;
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		openRowMenu(noteActions([selectedNote]), noteTitle(selectedNote), rect.right, rect.bottom + 4);
	}

	// ── Checklists ────────────────────────────────────────────────
	// `<ul data-checklist><li data-checked="true|false">`: plain list markup, so
	// typing, Enter and Tab work as in any list, and the box is drawn by CSS.

	/** Width of the strip in front of an item that holds its box. */
	const CHECKBOX_STRIP = 24;

	/** The checklist item whose box is under the pointer. */
	function checkboxAt(e: MouseEvent): HTMLElement | null {
		const item = (e.target as Element).closest<HTMLElement>('ul[data-checklist] > li');
		if (!item || !editorEl?.contains(item)) return null;
		const rect = item.getBoundingClientRect();
		const inStrip = e.clientX >= rect.left && e.clientX < rect.left + CHECKBOX_STRIP && e.clientY < rect.top + 28;
		return inStrip ? item : null;
	}

	/** Items the browser made — Enter, a paste, bullets turned into a checklist — get a state of their own. */
	function tidyChecklists(): void {
		for (const item of editorEl?.querySelectorAll('ul[data-checklist] > li:not([data-checked])') ?? []) {
			item.setAttribute('data-checked', 'false');
		}
		for (const item of editorEl?.querySelectorAll('ol > li[data-checked], ul:not([data-checklist]) > li[data-checked]') ?? []) {
			item.removeAttribute('data-checked');
		}
	}

	/** Enter copies the item with its tick; the new, still empty line is not done. */
	function uncheckNewItem(): void {
		const anchor = window.getSelection()?.anchorNode;
		const element = anchor instanceof Element ? anchor : anchor?.parentElement;
		const item = element?.closest<HTMLElement>('ul[data-checklist] > li');
		if (!item || !editorEl?.contains(item)) return;
		const above = item.previousElementSibling;
		const fresh = above && !above.textContent?.trim() ? above : item;
		fresh.setAttribute('data-checked', 'false');
	}

	// Global notes do not need a project, so only the project scope is blocked by
	// the absence of one.
	const needsProject = $derived(notesState.scope === 'project' && !projectState.currentProject);

	/**
	 * One line of meta beside the title.
	 *
	 * The write state and the note's age share a slot because they answer the
	 * same question — is what I see on screen what is stored — and only one of
	 * them is ever the interesting answer.
	 */
	// Both blocks of this pane are containers in their own right, so the border,
	// radius and background are declared once instead of drifting apart.
	const SURFACE =
		'rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm';

	const saveLabel = $derived.by(() => {
		switch (notesState.saveStatus) {
			case 'pending':
			case 'saving':
				return { text: 'Saving…', tone: 'text-slate-400', spin: true, icon: null };
			case 'error':
				return {
					text: 'Not saved',
					tone: 'text-red-600 dark:text-red-400',
					spin: false,
					icon: 'lucide:triangle-alert' as const
				};
			default: {
				const updated = selectedNote ? formatRelativeTime(selectedNote.updated_at) : '';
				return {
					text: updated ? `Updated ${updated}` : '',
					tone: 'text-slate-400 dark:text-slate-500',
					spin: false,
					icon: null
				};
			}
		}
	});
</script>

<!-- Two surfaces, not one: the title bar and the editor each sit on their own
     container, the way DB Client stacks its action bar above the panel it acts
     on. Running them together made the toolbar read as part of the title, and
     leaving the title on bare background made it read as floating chrome. -->
<div class="flex flex-col h-full min-h-0 gap-2 p-3">
	{#if needsProject}
		<div class="{SURFACE} flex-1 flex flex-col items-center justify-center gap-3 text-slate-500 dark:text-slate-400 text-sm p-6">
			<Icon name="lucide:sticky-note" class="w-10 h-10 opacity-30" />
			<span>Select a project to create notes</span>
		</div>
	{:else if !selectedNote}
		<div class="{SURFACE} flex-1 flex flex-col items-center justify-center gap-3 text-slate-500 dark:text-slate-400 text-sm p-6">
			<Icon name="lucide:sticky-note" class="w-10 h-10 opacity-30" />
			<span>Select a note, or add one with + on a collection</span>
		</div>
	{:else}
		<input bind:this={fileInputEl} type="file" accept="image/jpeg,image/png,image/gif,image/webp" multiple onchange={handleFileInputChange} class="hidden" />

		<!-- Title row: the note's name, its state, and its one action. There is no
		     Save — the store writes on a debounce, so a button here would only be
		     a no-op the user felt obliged to press. -->
		<div class="{SURFACE} flex items-center gap-2 px-3 py-1.5 shrink-0">
			<input
				type="text"
				bind:value={title}
				oninput={scheduleSave}
				onblur={() => void flushNoteSave()}
				placeholder="Title"
				aria-label="Note title"
				autocomplete="off"
				spellcheck="false"
				class="flex-1 min-w-0 px-1 py-1 text-base font-semibold bg-transparent outline-none text-slate-900 dark:text-slate-100 placeholder:text-slate-400 placeholder:font-normal"
			/>
			<span
				class="hidden sm:flex items-center gap-1.5 shrink-0 text-xs {saveLabel.tone}"
				aria-live="polite"
			>
				{#if saveLabel.spin}
					<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
				{:else if saveLabel.icon}
					<Icon name={saveLabel.icon} class="w-3.5 h-3.5" />
				{/if}
				{saveLabel.text}
			</span>
			<button
				type="button"
				onclick={() => void sendToChat([selectedNote])}
				title="Send to chat"
				aria-label="Send to chat"
				class="flex items-center justify-center w-8 h-8 shrink-0 rounded-lg text-slate-500 hover:text-violet-600 hover:bg-violet-500/10 transition-colors"
			>
				<Icon name="lucide:message-square-plus" class="w-4 h-4" />
			</button>
			<button
				type="button"
				onclick={copyWholeNote}
				title="Copy note with its images"
				aria-label="Copy note"
				class="flex items-center justify-center w-8 h-8 shrink-0 rounded-lg text-slate-500 hover:text-violet-600 hover:bg-violet-500/10 transition-colors"
			>
				<Icon name="lucide:copy" class="w-4 h-4" />
			</button>
			<button
				type="button"
				onclick={() => requestDeleteNotes([selectedNote.id])}
				title="Delete"
				aria-label="Delete"
				class="flex items-center justify-center w-8 h-8 shrink-0 rounded-lg text-slate-500 hover:text-red-600 hover:bg-red-500/10 transition-colors"
			>
				<Icon name="lucide:trash-2" class="w-4 h-4" />
			</button>
			<button
				type="button"
				onclick={openNoteMenu}
				title="More actions"
				aria-label="More actions"
				aria-haspopup="menu"
				class="flex items-center justify-center w-8 h-8 shrink-0 rounded-lg text-slate-500 hover:text-violet-600 hover:bg-violet-500/10 transition-colors"
			>
				<Icon name="lucide:ellipsis" class="w-4 h-4" />
			</button>
		</div>

		{#if selectedNote.status}
			<div class="{SURFACE} flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2 shrink-0 text-xs text-slate-500 dark:text-slate-400">
				<label class="flex items-center gap-2">
					Column
					<select class={FIELD} value={selectedNote.column_id} onchange={(e) => moveToColumn(e.currentTarget.value)}>
						{#each notesState.columns as column (column.id)}<option value={column.id}>{column.name}</option>{/each}
					</select>
				</label>
				<label class="flex items-center gap-2">
					Priority
					<select class={FIELD} value={selectedNote.priority} onchange={(e) => setDetails({ priority: Number(e.currentTarget.value) as NotePriority })}>
						{#each NOTE_PRIORITIES as priority (priority)}<option value={priority}>{PRIORITY_LABELS[priority]}</option>{/each}
					</select>
				</label>
				<label class="flex items-center gap-2">
					Due
					<input type="date" class="{FIELD} dark:[color-scheme:dark]" value={selectedNote.due_date ?? ''} onchange={(e) => setDetails({ dueDate: e.currentTarget.value || null })} />
				</label>
				<label class="flex items-center gap-2 min-w-0">
					Collection
					<select class="{FIELD} max-w-40" value={selectedNote.collection_id} onchange={(e) => moveToCollection(e.currentTarget)}>
						{#each notesState.collections as collection (collection.id)}<option value={collection.id}>{collection.name}</option>{/each}
						<option value={NEW_COLLECTION}>+ New collection…</option>
					</select>
				</label>
			</div>
		{/if}

		{#if selectedNote.chats.length > 0}
			<div class="{SURFACE} px-3 py-2 shrink-0"><NoteChats chats={selectedNote.chats} /></div>
		{/if}

		<div class="{SURFACE} flex-1 min-h-0 flex flex-col overflow-hidden">
			<NoteToolbar editor={editorEl} onUploadClick={() => fileInputEl?.click()} />

			<!-- WYSIWYG Editor - drag & drop directly on board -->
			<div bind:this={editorWrapperEl} class="relative flex-1 flex flex-col min-h-0 overflow-hidden">
			<div
				bind:this={editorEl}
				contenteditable="true"
				spellcheck="false"
				role="textbox"
				aria-multiline="true"
				data-placeholder="Write your note... Use the toolbar for formatting."
				class="flex-1 w-full p-4 text-sm leading-relaxed bg-transparent outline-none overflow-auto prose prose-sm dark:prose-invert max-w-none
					focus:outline-none {isDragging ? 'ring-2 ring-violet-500/50 bg-violet-50/30 dark:bg-violet-950/20' : ''}
					[&:empty:before]:content-[attr(data-placeholder)] [&:empty:before]:text-slate-400 [&:empty:before]:pointer-events-none
					prose-headings:font-semibold prose-h1:text-2xl prose-h2:text-xl prose-h3:text-lg
					prose-p:my-2 prose-ul:list-disc prose-ol:list-decimal prose-li:my-1
					prose-a:text-violet-600 dark:prose-a:text-violet-400 prose-a:underline
					prose-code:bg-slate-100 dark:prose-code:bg-slate-800 prose-code:px-1 prose-code:py-0.5 prose-code:rounded prose-code:text-xs prose-code:font-mono
					prose-pre:bg-slate-100 dark:prose-pre:bg-slate-800 prose-pre:p-3 prose-pre:rounded-lg prose-pre:overflow-auto
					prose-img:rounded-lg prose-img:my-2 prose-img:max-w-full prose-img:cursor-pointer hover:prose-img:ring-2 hover:prose-img:ring-violet-400"
				oninput={handleEditorInput}
				onblur={() => void flushNoteSave()}
				onclick={handleEditorClick}
				onkeydown={handleEditorKeydown}
				oncontextmenu={handleImageContextMenu}
				onpointerdown={handleEditorPointerDown}
				onpointermove={handleEditorPointerMove}
				onpointerup={cancelLongPress}
				onpointercancel={cancelLongPress}
				onmousedown={handleEditorMouseDown}
				oncopy={handleCopyOrCut}
				oncut={handleCopyOrCut}
				onpaste={handlePaste}
				ondragover={handleDragOver}
				ondragleave={handleDragLeave}
				ondrop={handleDrop}
			></div>

			{#if hasTextSelection}
				<MentionSelectionButton onclick={mentionSelectedText} />
			{/if}

			{#if imageOverlayPos}
				<!-- The way in to the image's actions without a right-click — on a
				     touchscreen, the only obvious one. -->
				<button
					type="button"
					onclick={openImageMenuFromButton}
					title="Image actions"
					aria-label="Image actions"
					aria-haspopup="menu"
					class="absolute z-20 flex items-center justify-center rounded-full bg-slate-900/80 text-white hover:bg-violet-600 transition-colors shadow-md
						{isTouch ? 'w-9 h-9' : 'w-8 h-8'}"
					style="left: {imageOverlayPos.x}px; top: {imageOverlayPos.y}px"
				>
					<Icon name="lucide:ellipsis" class={isTouch ? 'w-5 h-5' : 'w-4 h-4'} />
				</button>
			{/if}
			</div>
		</div>
	{/if}
</div>

{#if imageMenu}
	<ContextMenu
		items={imageMenuItems}
		x={imageMenu.x}
		y={imageMenu.y}
		presentation="auto"
		title={imageMenu.target.getAttribute('alt') || 'Image'}
		onSelect={handleImageMenuSelect}
		onClose={closeImageMenu}
	/>
{/if}

<Lightbox isOpen={viewerOpen} items={viewerItems} onClose={closeImageViewer} />

<style>
	/* Ensure contenteditable placeholder and formatting look like editor */
	[contenteditable]:empty:before {
		content: attr(data-placeholder);
		color: rgb(148 163 184);
		pointer-events: none;
	}
	[contenteditable] :global(h1) { font-size: 1.5rem; font-weight: 700; margin: 0.75rem 0 0.5rem; }
	[contenteditable] :global(h2) { font-size: 1.25rem; font-weight: 600; margin: 0.75rem 0 0.5rem; }
	[contenteditable] :global(h3) { font-size: 1.1rem; font-weight: 600; margin: 0.5rem 0 0.25rem; }
	[contenteditable] :global(ul) { list-style: disc; padding-left: 1.5rem; margin: 0.5rem 0; }
	[contenteditable] :global(ol) { list-style: decimal; padding-left: 1.5rem; margin: 0.5rem 0; }
	/* The box is drawn in the item's own padding, where `checkboxAt` looks for it. */
	[contenteditable] :global(ul[data-checklist]) { list-style: none; padding-left: 0; }
	[contenteditable] :global(ul[data-checklist] > li) { position: relative; list-style: none; padding-left: 1.75rem; margin: 0.25rem 0; }
	[contenteditable] :global(ul[data-checklist] > li::before) {
		content: ''; position: absolute; left: 0.125rem; top: 0.2rem; width: 1rem; height: 1rem; border-radius: 4px; cursor: pointer;
		border: 1.5px solid rgb(148 163 184); background: transparent center / 0.75rem no-repeat;
	}
	[contenteditable] :global(ul[data-checklist] > li[data-checked='true']) { color: rgb(148 163 184); text-decoration: line-through; }
	[contenteditable] :global(ul[data-checklist] > li[data-checked='true']::before) {
		border-color: rgb(124 58 237); background-color: rgb(124 58 237);
		background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E");
	}
	[contenteditable] :global(a) { color: rgb(124 58 237); text-decoration: underline; }
	[contenteditable] :global(code) { background: rgb(241 245 249); padding: 0.15rem 0.3rem; border-radius: 4px; font-family: monospace; font-size: 0.85em; }
	:global(.dark) [contenteditable] :global(code) { background: rgb(30 41 59); }
	[contenteditable] :global(pre) { background: rgb(241 245 249); padding: 0.75rem; border-radius: 8px; overflow: auto; margin: 0.75rem 0; }
	:global(.dark) [contenteditable] :global(pre) { background: rgb(30 41 59); }
	/* No iOS long-press callout: it only offers the blob URL, and the press
	   opens the note's own image menu instead. */
	/* Inline, not the block every <img> gets from the base styles: a picture
	   shares its line with words or another picture, and is on a line of its
	   own only when it is alone there or too wide to share. */
	[contenteditable] :global(img) { display: inline-block; vertical-align: bottom; max-width: 100%; border-radius: 6px; margin: 4px 2px; -webkit-touch-callout: none; }
	[contenteditable] :global(u) { text-decoration: underline; }
	[contenteditable] :global(s), [contenteditable] :global(del) { text-decoration: line-through; }
</style>

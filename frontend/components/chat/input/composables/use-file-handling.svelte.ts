import { addNotification } from '$frontend/stores/ui/notification.svelte';
import { debug } from '$shared/utils/logger';
import { FOLDER_MEDIA_TYPE } from '$shared/constants/attachments';
import { effectiveMimeType } from '$frontend/utils/file-type';
import { CONTEXT_MEDIA_TYPE, readContextHeaderFromBase64 } from '$shared/utils/context-document';
import { fetchStoredAttachment, storeFolder, uploadAttachment } from '$frontend/utils/attachment-upload';
import { isPickedFolder, type Picked, type PickedFolder } from '$frontend/utils/picked-files';
import type { ContextSource } from '$shared/types/mentions';
import type { FolderViewEntry } from '$frontend/components/common/overlay/Lightbox.svelte';

// ── File attachment type ──────────────────────────────────────
/** `file` is anything the model does not read inline — it is saved and named in the prompt. */
export type FileCategory = 'image' | 'pdf' | 'audio' | 'video' | 'folder' | 'file';

/**
 * One file in the message box.
 *
 * A file the user adds is uploaded at once (`upload` while it goes, `blob`
 * once the server has it) and the message names it by `blob`. A snapshot —
 * text the browser writes itself for an `@` mention — and a file restored
 * from bytes keep `base64` instead and travel with the message.
 */
export interface FileAttachment {
	id: string;
	name: string;
	mediaType: string;
	size: number;
	type: FileCategory;
	/** The bytes in this browser, while uploading and for a thumbnail. */
	file?: File;
	base64?: string;
	/** The stored file, once uploaded. */
	blob?: string;
	/** While uploading: bytes sent so far; `failed` says why it stopped. */
	upload?: { loaded: number; failed?: string };
	/** A folder: how many files it holds, and — while this browser has them — the files. */
	folder?: { count: number; entries?: FolderViewEntry[] };
	previewUrl?: string;
	/** What an `@` mention attached, read from the document's own header. */
	context?: ContextSource;
}

/**
 * An attachment as stored outside the box — in a draft, a queued message, a
 * message being edited, a send given back: by its stored id or its bytes.
 */
export interface AttachmentSource {
	id?: string;
	fileName: string;
	mediaType: string;
	size?: number;
	blob?: string;
	/** base64 */
	data?: string;
	/** What a snapshot is, so its card says so without reading the file. */
	context?: ContextSource;
}

// ── MIME types per input modality ─────────────────────────────
export const MIME_BY_MODALITY: Record<Exclude<FileCategory, 'file' | 'folder'>, readonly string[]> = {
	image: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
	pdf: ['application/pdf'],
	audio: ['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'audio/mp4'],
	video: ['video/mp4', 'video/webm', 'video/ogg'],
};

/** Category of a MIME type; anything unknown is a plain file. */
export function categoryForMime(mimeType: string): FileCategory {
	if (mimeType === FOLDER_MEDIA_TYPE) return 'folder';
	for (const [category, mimes] of Object.entries(MIME_BY_MODALITY)) {
		if ((mimes as readonly string[]).includes(mimeType)) return category as FileCategory;
	}
	return mimeType.startsWith('image/') ? 'image' : 'file';
}

/**
 * Rebuild an attachment from its bytes (a snapshot, a send given back, a
 * message from before uploads). The single place that decodes one.
 */
export function attachmentFromBase64(source: {
	id?: string;
	fileName: string;
	mediaType: string;
	base64: string;
}): FileAttachment | null {
	try {
		const byteString = atob(source.base64);
		const bytes = new Uint8Array(byteString.length);
		for (let i = 0; i < byteString.length; i++) {
			bytes[i] = byteString.charCodeAt(i);
		}
		const mediaType = effectiveMimeType(source.fileName, source.mediaType);
		const blob = new Blob([bytes], { type: mediaType });
		const type = categoryForMime(mediaType);
		const context = readContextHeaderFromBase64(source.base64, mediaType) ?? undefined;
		return {
			id: source.id ?? crypto.randomUUID(),
			name: source.fileName,
			mediaType,
			size: bytes.length,
			file: new File([blob], source.fileName, { type: mediaType }),
			type,
			base64: source.base64,
			previewUrl: type === 'image' ? URL.createObjectURL(blob) : undefined,
			...(context && { context })
		};
	} catch (error) {
		debug.error('chat', 'Error decoding attachment:', error);
		return null;
	}
}

/** An attachment the server already stores. Its thumbnail, if any, loads later. */
export function attachmentFromStored(source: { id?: string; fileName: string; mediaType: string; size?: number; blob: string; context?: ContextSource }): FileAttachment {
	const mediaType = source.mediaType === FOLDER_MEDIA_TYPE ? FOLDER_MEDIA_TYPE : effectiveMimeType(source.fileName, source.mediaType);
	return {
		id: source.id ?? crypto.randomUUID(),
		name: source.fileName,
		mediaType,
		size: source.size ?? 0,
		type: categoryForMime(mediaType),
		blob: source.blob,
		...(source.context && { context: source.context })
	};
}

/** An attachment from wherever it was kept: by its stored id, else its bytes. */
export function attachmentFromSource(source: AttachmentSource): FileAttachment | null {
	if (source.blob) return attachmentFromStored({ ...source, blob: source.blob });
	if (source.data !== undefined) return attachmentFromBase64({ id: source.id, fileName: source.fileName, mediaType: source.mediaType, base64: source.data });
	return null;
}

/** What the message (or a draft) carries for an attachment. */
export function attachmentToSource(attachment: FileAttachment): AttachmentSource | null {
	if (attachment.blob) {
		return {
			id: attachment.id,
			fileName: attachment.name,
			mediaType: attachment.mediaType,
			size: attachment.size,
			blob: attachment.blob,
			...(attachment.context && { context: attachment.context })
		};
	}
	if (attachment.base64 !== undefined) {
		return { id: attachment.id, fileName: attachment.name, mediaType: attachment.mediaType, size: attachment.size, data: attachment.base64 };
	}
	return null;
}

/** A snapshot dropped back in is still one; only a small markdown file can be. */
const SNAPSHOT_PROBE_BYTES = 1024 * 1024;

/**
 * The file with a usable MIME type. Browsers leave it empty for many files
 * (most on Android), which made a PDF a generic "file" with no preview.
 */
function withMimeType(file: File): File {
	const mediaType = effectiveMimeType(file.name, file.type);
	if (mediaType === file.type) return file;
	return new File([file], file.name, { type: mediaType, lastModified: file.lastModified });
}

function readAsBase64(file: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
		reader.onerror = reject;
		reader.readAsDataURL(file);
	});
}

// ── Composable ────────────────────────────────────────────────
interface FileHandlingOptions {
	/** An upload finished: the attachment now names a stored file. */
	onUploaded?: () => void;
}

export function useFileHandling(options: FileHandlingOptions = {}) {
	let attachedFiles = $state<FileAttachment[]>([]);
	// Files still being read, so the list can hold their place. A count, not
	// a flag: a paste landing while a drop is still being read must not mark
	// processing as finished when the first batch is.
	let pendingCount = $state(0);
	// Uploads running, by attachment id — not state: nothing renders them.
	const transfers = new Map<string, Array<() => void>>();

	function update(id: string, change: Partial<FileAttachment>) {
		attachedFiles = attachedFiles.map((attachment) => (attachment.id === id ? { ...attachment, ...change } : attachment));
	}

	/** Whether a mentioned task is only referred to, rather than sent to be worked on. */
	function setReferenceOnly(id: string, referenceOnly: boolean) {
		const context = attachedFiles.find((attachment) => attachment.id === id)?.context;
		if (context) update(id, { context: { ...context, referenceOnly: referenceOnly || undefined } });
	}

	function cancelTransfer(id: string) {
		for (const abort of transfers.get(id) ?? []) abort();
		transfers.delete(id);
	}

	function isAbort(error: unknown): boolean {
		return error instanceof DOMException && error.name === 'AbortError';
	}

	/** Upload one file; resolves with its stored id. Registers its abort under `id`. */
	async function send(id: string, file: Blob, onProgress: (loaded: number) => void): Promise<string> {
		const upload = uploadAttachment(file, onProgress);
		transfers.set(id, [...(transfers.get(id) ?? []), upload.abort]);
		try {
			return (await upload.done).blob;
		} finally {
			const left = (transfers.get(id) ?? []).filter((abort) => abort !== upload.abort);
			if (left.length > 0) transfers.set(id, left);
			else transfers.delete(id);
		}
	}

	/**
	 * Upload whatever is in the box but not stored yet — a snapshot built in
	 * this browser, a file given back from bytes — so every attachment reaches
	 * the server the same way, by its stored id, whatever its size.
	 */
	function uploadPending(list: FileAttachment[]) {
		for (const attachment of list) {
			if (attachment.blob || attachment.upload || !attachment.file) continue;
			update(attachment.id, { upload: { loaded: 0 } });
			void uploadFile(attachment);
		}
	}

	async function uploadFile(attachment: FileAttachment) {
		if (!attachment.file) return;
		try {
			const blob = await send(attachment.id, attachment.file, (loaded) => update(attachment.id, { upload: { loaded } }));
			if (!attachedFiles.some((item) => item.id === attachment.id)) return;
			// Stored now: the message and the draft name it; the bytes need not travel.
			update(attachment.id, { blob, upload: undefined, base64: undefined });
			options.onUploaded?.();
		} catch (error) {
			if (isAbort(error)) return;
			debug.warn('chat', `Uploading ${attachment.name} failed:`, error);
			update(attachment.id, { upload: { loaded: 0, failed: error instanceof Error ? error.message : 'Upload failed' } });
		}
	}

	/** A folder's files, three at a time, then the folder itself. */
	async function uploadFolder(attachment: FileAttachment, folder: PickedFolder) {
		const sent = new Map<number, number>();
		const progress = () => update(attachment.id, { upload: { loaded: [...sent.values()].reduce((a, b) => a + b, 0) } });
		const entries: Array<{ path: string; blob: string; size: number; mediaType: string }> = [];
		try {
			let next = 0;
			const worker = async () => {
				while (next < folder.files.length) {
					const index = next++;
					const { path, file } = folder.files[index];
					const typed = withMimeType(file);
					const blob = await send(attachment.id, typed, (loaded) => {
						sent.set(index, loaded);
						progress();
					});
					sent.set(index, file.size);
					entries.push({ path, blob, size: file.size, mediaType: typed.type });
				}
			};
			await Promise.all([worker(), worker(), worker()]);
			const stored = await storeFolder(folder.name, entries);
			if (!attachedFiles.some((item) => item.id === attachment.id)) return;
			update(attachment.id, { blob: stored.blob, size: stored.size, upload: undefined });
			options.onUploaded?.();
		} catch (error) {
			cancelTransfer(attachment.id);
			if (isAbort(error)) return;
			debug.warn('chat', `Uploading folder ${folder.name} failed:`, error);
			update(attachment.id, { upload: { loaded: 0, failed: error instanceof Error ? error.message : 'Upload failed' } });
		}
	}

	// The folders being uploaded, so a failed one can be tried again.
	const pickedFolders = new Map<string, PickedFolder>();

	/** Read files and folders in and start their uploads; resolves with what was added, in order. */
	async function processFiles(picked: Picked[] | FileList): Promise<FileAttachment[]> {
		const added: FileAttachment[] = [];
		const items = Array.from(picked as ArrayLike<Picked>);
		pendingCount += items.length;
		const duplicates: string[] = [];
		let skipped = 0;

		try {
			for (const item of items) {
				try {
					if (isPickedFolder(item)) {
						skipped += item.skipped;
						if (item.files.length === 0) continue;
						const size = item.files.reduce((total, entry) => total + entry.file.size, 0);
						const attachment: FileAttachment = {
							id: crypto.randomUUID(),
							name: item.name,
							mediaType: FOLDER_MEDIA_TYPE,
							size,
							type: 'folder',
							folder: {
								count: item.files.length,
								entries: item.files.map(({ path, file }) => ({ path, size: file.size, mediaType: effectiveMimeType(file.name, file.type), file }))
							},
							upload: { loaded: 0 }
						};
						attachedFiles = [...attachedFiles, attachment];
						added.push(attachment);
						pickedFolders.set(attachment.id, item);
						void uploadFolder(attachment, item);
						continue;
					}

					const file = withMimeType(item);
					if (attachedFiles.some((f) => f.name === file.name && f.size === file.size)) {
						duplicates.push(file.name);
						continue;
					}

					const category = categoryForMime(file.type);
					// A snapshot dropped back in (saved from an earlier message) is still one.
					if (file.type === CONTEXT_MEDIA_TYPE && file.size <= SNAPSHOT_PROBE_BYTES) {
						const base64 = await readAsBase64(file);
						const context = readContextHeaderFromBase64(base64, file.type);
						if (context) {
							const attachment: FileAttachment = { id: crypto.randomUUID(), name: file.name, mediaType: file.type, size: file.size, type: category, file, base64, context };
							attachedFiles = [...attachedFiles, attachment];
							added.push(attachment);
							uploadPending([attachment]);
							continue;
						}
					}

					const attachment: FileAttachment = {
						id: crypto.randomUUID(),
						name: file.name,
						mediaType: file.type,
						size: file.size,
						type: category,
						file,
						upload: { loaded: 0 },
						previewUrl: category === 'image' ? URL.createObjectURL(file) : undefined
					};
					attachedFiles = [...attachedFiles, attachment];
					added.push(attachment);
					void uploadFile(attachment);
				} catch (error) {
					debug.error('chat', 'Error processing file:', error);
					addNotification({
						type: 'error',
						title: 'Could not attach the file',
						message: `Failed to process ${item.name}`,
						duration: 3000
					});
				} finally {
					pendingCount--;
				}
			}
		} finally {
			if (duplicates.length > 0) {
				addNotification({
					type: 'info',
					title: 'Already attached',
					message: `${listNames(duplicates)} ${duplicates.length === 1 ? 'is' : 'are'} already attached`,
					duration: 3000
				});
			}
			if (skipped > 0) {
				addNotification({
					type: 'info',
					title: 'Some files left out',
					message: `${skipped} item${skipped === 1 ? '' : 's'} (.git, node_modules, OS files) ${skipped === 1 ? 'was' : 'were'} not attached`,
					duration: 4000
				});
			}
		}
		return added;
	}

	function listNames(names: string[]): string {
		if (names.length <= 2) return names.join(' and ');
		return `${names[0]} and ${names.length - 1} more`;
	}

	/** Try a failed upload again. */
	function retryUpload(id: string) {
		const attachment = attachedFiles.find((item) => item.id === id);
		if (!attachment?.upload?.failed) return;
		update(id, { upload: { loaded: 0 } });
		const fresh = { ...attachment, upload: { loaded: 0 } };
		const folder = pickedFolders.get(id);
		if (folder) void uploadFolder(fresh, folder);
		else void uploadFile(fresh);
	}

	/** Thumbnails of images that came back as stored files, fetched once each. */
	function loadThumbnails(list: FileAttachment[]) {
		for (const attachment of list) {
			if (attachment.type !== 'image' || attachment.previewUrl || !attachment.blob) continue;
			fetchStoredAttachment(attachment.blob, attachment.mediaType)
				.then((data) => {
					if (!attachedFiles.some((item) => item.id === attachment.id)) return;
					update(attachment.id, { previewUrl: URL.createObjectURL(data) });
				})
				.catch((error) => debug.warn('chat', `No thumbnail for ${attachment.name}:`, error));
		}
	}

	function forget(attachment: FileAttachment) {
		cancelTransfer(attachment.id);
		pickedFolders.delete(attachment.id);
		if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
	}

	function removeAttachment(id: string) {
		const attachment = attachedFiles.find((f) => f.id === id);
		if (attachment) forget(attachment);
		attachedFiles = attachedFiles.filter((f) => f.id !== id);
	}

	/** Swap in a new set, releasing the previews and uploads of the ones that go away. */
	function replaceAttachments(next: FileAttachment[]) {
		const kept = new Set(next.map((attachment) => attachment.id));
		for (const attachment of attachedFiles) {
			if (!kept.has(attachment.id)) forget(attachment);
		}
		attachedFiles = next;
		loadThumbnails(next);
		uploadPending(next);
	}

	function clearAllAttachments() {
		replaceAttachments([]);
	}

	/**
	 * Take the attachments out of the composer without releasing their
	 * previews — a send that does not reach the server gives them back
	 * (restoreAttachments), one that does lets them go (releaseAttachments).
	 */
	function takeAttachments(): FileAttachment[] {
		const taken = attachedFiles;
		attachedFiles = [];
		return taken;
	}

	function restoreAttachments(taken: FileAttachment[]) {
		attachedFiles = [...taken, ...attachedFiles];
		uploadPending(taken);
	}

	function releaseAttachments(taken: FileAttachment[]) {
		for (const attachment of taken) forget(attachment);
	}

	function handleFileSelect(fileInputElement: HTMLInputElement | undefined) {
		fileInputElement?.click();
	}

	async function handleFileInputChange(event: Event, toPicked: (files: File[]) => Picked[] = (files) => files): Promise<FileAttachment[]> {
		const input = event.target as HTMLInputElement;
		if (input.files && input.files.length > 0) {
			const files = Array.from(input.files);
			input.value = '';
			return processFiles(toPicked(files));
		}
		return [];
	}

	/**
	 * Hold a place for attachments still on their way — a mention being
	 * captured. Returns the release; call it once, whatever the outcome.
	 */
	function holdPlace(): () => void {
		pendingCount++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			pendingCount--;
		};
	}

	return {
		get attachedFiles() { return attachedFiles; },
		get isProcessingFiles() { return pendingCount > 0; },
		/** Files still being read. */
		get pendingCount() { return pendingCount; },
		/** Uploads still going. */
		get isUploading() { return attachedFiles.some((attachment) => attachment.upload && !attachment.upload.failed); },
		/** Uploads that stopped and need a retry or removal. */
		get hasFailedUploads() { return attachedFiles.some((attachment) => attachment.upload?.failed); },

		holdPlace,
		processFiles,
		retryUpload,
		removeAttachment,
		setReferenceOnly,
		replaceAttachments,
		clearAllAttachments,
		takeAttachments,
		restoreAttachments,
		releaseAttachments,
		handleFileSelect,
		handleFileInputChange,
	};
}

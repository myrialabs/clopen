/**
 * Where the clipboard finds each file of the chat box: its stored id once
 * uploaded, its bytes for a snapshot, else a preview of the file in this
 * page — enough for a paste here while the upload is still going.
 */

import type { FileAttachment } from '$frontend/components/chat/input/composables/use-file-handling.svelte';
import type { ClipSource } from '$frontend/utils/rich-clipboard';

// One preview per file for the life of the page: a paste may come long after the copy.
const previews = new WeakMap<File, string>();

function previewOf(file: File): string {
	let url = previews.get(file);
	if (!url) {
		url = URL.createObjectURL(file);
		previews.set(file, url);
	}
	return url;
}

export function attachmentClipSource(attachment: FileAttachment): ClipSource {
	const base: ClipSource = {
		name: attachment.name,
		mediaType: attachment.mediaType,
		size: attachment.size,
		...(attachment.context && { context: attachment.context })
	};
	// The thumbnail rides along so apps outside Clopen get the picture itself.
	if (attachment.blob) return { ...base, blob: attachment.blob, ...(attachment.previewUrl && { src: attachment.previewUrl }) };
	if (attachment.base64 !== undefined) return { ...base, data: attachment.base64 };
	// A folder still uploading has no single file to hand over: it is only named.
	if (attachment.file && attachment.type !== 'folder') return { ...base, src: attachment.previewUrl ?? previewOf(attachment.file) };
	return base;
}

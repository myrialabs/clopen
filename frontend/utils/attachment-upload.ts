/**
 * Chat attachments over HTTP (backend/http/chat-attachments.ts).
 *
 * A file is uploaded as soon as it is attached, streamed with real progress,
 * and the message names it by the id the server stored it under. Nothing but
 * the disk limits its size. XHR rather than fetch: only XHR reports upload
 * progress.
 */

import { authStore } from '$frontend/stores/features/auth.svelte';

export interface StoredFile {
	blob: string;
	size: number;
}

export interface Upload {
	done: Promise<StoredFile>;
	abort: () => void;
}

function token(): string {
	const value = authStore.sessionToken;
	if (!value) throw new Error('Not signed in');
	return value;
}

/** Upload one file; `onProgress` gets the bytes sent so far. */
export function uploadAttachment(file: Blob, onProgress?: (loaded: number) => void): Upload {
	const xhr = new XMLHttpRequest();
	const done = new Promise<StoredFile>((resolve, reject) => {
		try {
			xhr.open('POST', `/api/chat/attachments?size=${file.size}`);
			xhr.setRequestHeader('Authorization', `Bearer ${token()}`);
			// Never parsed on the way in: the body is the file, whatever its type.
			xhr.setRequestHeader('Content-Type', 'application/octet-stream');
		} catch (error) {
			reject(error);
			return;
		}
		xhr.upload.onprogress = (event) => {
			if (event.lengthComputable) onProgress?.(event.loaded);
		};
		xhr.onload = () => {
			if (xhr.status >= 200 && xhr.status < 300) {
				try {
					resolve(JSON.parse(xhr.responseText) as StoredFile);
				} catch {
					reject(new Error('The server answered the upload with something unreadable'));
				}
			} else {
				reject(new Error((xhr.responseText || '').trim() || `Upload failed (HTTP ${xhr.status})`));
			}
		};
		xhr.onerror = () => reject(new Error('Network error during upload'));
		xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
		xhr.send(file);
	});
	return { done, abort: () => xhr.abort() };
}

/** Store a folder whose files are already uploaded. */
export async function storeFolder(
	name: string,
	entries: Array<{ path: string; blob: string; size: number; mediaType: string }>
): Promise<StoredFile & { count: number }> {
	const response = await fetch('/api/chat/attachments/folder', {
		method: 'POST',
		headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ name, entries })
	});
	if (!response.ok) throw new Error((await response.text()).trim() || `Could not attach the folder (HTTP ${response.status})`);
	return response.json();
}

/** A stored attachment's bytes, for the viewer or a thumbnail. */
export async function fetchStoredAttachment(blob: string, mediaType: string): Promise<Blob> {
	const params = new URLSearchParams({ type: mediaType });
	const response = await fetch(`/api/chat/attachments/${blob}?${params.toString()}`, {
		headers: { Authorization: `Bearer ${token()}` }
	});
	if (!response.ok) throw new Error(response.status === 404 ? 'This attachment is no longer stored' : `Could not load the attachment (HTTP ${response.status})`);
	return response.blob();
}

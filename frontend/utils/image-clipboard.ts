/**
 * Images on the clipboard and onto the device.
 *
 * Shared by every place that hands a picture to the user — preview
 * screenshots, images on a previewed page, images in Notes — because the
 * clipboard has the same two rules for all of them and each copy that forgot
 * one failed silently:
 *
 * - Browsers only accept `image/png`. A JPEG, WebP or GIF written as itself is
 *   refused, so everything is re-encoded first.
 * - Image clipboard access only exists on secure pages (HTTPS or localhost).
 *   Clopen reached over plain HTTP on a network address is neither, so the
 *   reason is reported instead of a copy that does nothing.
 */

/** Why the clipboard cannot take an image here, or null when it can. */
export function clipboardBlocker(): string | null {
	if (typeof window === 'undefined') return 'No clipboard is available here';
	if (!window.isSecureContext) {
		return 'Your browser only lets secure pages (HTTPS or localhost) copy images. Download it instead, or open Clopen over HTTPS.';
	}
	if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
		return 'This browser cannot copy images to the clipboard. Download it instead.';
	}
	return null;
}

/** A PNG of any image the browser can decode — the only type clipboards accept. */
export async function toPng(blob: Blob): Promise<Blob> {
	if (blob.type === 'image/png') return blob;
	const bitmap = await createImageBitmap(blob);
	try {
		const canvas = document.createElement('canvas');
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
		return await new Promise<Blob>((resolve, reject) => {
			canvas.toBlob(
				(png) => (png ? resolve(png) : reject(new Error('The image could not be encoded'))),
				'image/png'
			);
		});
	} finally {
		bitmap.close();
	}
}

/**
 * Put an image on the clipboard.
 *
 * Takes a promise on purpose and must be called straight from the click: the
 * clipboard only accepts a write made during a user gesture, and the bytes are
 * often still on their way. Handing `ClipboardItem` the pending image keeps
 * the write inside the gesture — Safari refuses anything else.
 */
export async function copyImage(image: Blob | Promise<Blob>): Promise<void> {
	const blocker = clipboardBlocker();
	if (blocker) throw new Error(blocker);
	await navigator.clipboard.write([new ClipboardItem({ 'image/png': Promise.resolve(image).then(toPng) })]);
}

/** Save to the device. Browsers put it in the user's Downloads folder. */
export function downloadImage(blob: Blob, fileName: string): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = fileName;
	document.body.appendChild(link);
	link.click();
	link.remove();
	// Revoked a beat later: some browsers start reading the blob after the click returns.
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Save an image the way the device expects.
 *
 * On a phone a download lands in a Files folder nobody looks in; the share
 * sheet is where "Save Image" lives. Desktops, and phones that cannot share
 * files, get a regular download. Must be called from the gesture, like copy.
 */
export async function saveImageToDevice(blob: Blob, fileName: string): Promise<void> {
	const touch = typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
	if (touch && typeof navigator.canShare === 'function') {
		const file = new File([blob], fileName, { type: blob.type });
		if (navigator.canShare({ files: [file] })) {
			try {
				await navigator.share({ files: [file] });
				return;
			} catch (error) {
				// Dismissing the sheet is the user's answer, not a failure.
				if (error instanceof DOMException && error.name === 'AbortError') return;
			}
		}
	}
	downloadImage(blob, fileName);
}

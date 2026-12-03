/**
 * Preview screenshots — capture and delivery.
 *
 * Capture is always the backend's: the page is rendered by its own browser at
 * the emulated viewport's resolution. There is deliberately no second path
 * that reads the picture off the stream — that picture is sized for whoever
 * is watching and compressed for the wire, so it would quietly hand over a
 * worse image. A capture that fails is reported as failed.
 *
 * Delivery is the viewer's: the clipboard, the device's Downloads folder, the
 * open chat's message box, or a file in the workspace.
 */

import ws from '$frontend/utils/ws';
import { addToComposer } from '$frontend/stores/ui/chat-input.svelte';
import { sessionState } from '$frontend/stores/core/sessions.svelte';
import { MAX_ATTACHMENT_BYTES } from '$shared/constants/attachments';
import type { DeviceSize } from '$frontend/utils/preview-constants';
import type { ScreenshotMeta } from '$frontend/components/preview/browser/core/screenshot-naming';

export type ScreenshotFormat = 'png' | 'jpeg';

export type ScreenshotTarget =
	| { kind: 'viewport' }
	| { kind: 'fullPage' }
	| { kind: 'element'; x: number; y: number; depth?: number }
	| { kind: 'region'; x: number; y: number; width: number; height: number };

export interface ScreenshotImage {
	blob: Blob;
	width: number;
	height: number;
	meta: ScreenshotMeta;
}

export interface PickedElement {
	rect: { x: number; y: number; width: number; height: number };
	label: string;
	depth: number;
	hasParent: boolean;
}

export type GitIgnoreState = 'ignored' | 'not-ignored' | 'no-repo';

const CAPTURE_TIMEOUT_MS = 60_000;
const RESPONSIVE_TIMEOUT_MS = 180_000;

function base64ToBlob(data: string, mimeType: string): Blob {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return new Blob([bytes], { type: mimeType });
}

export async function blobToBase64(blob: Blob): Promise<string> {
	const buffer = new Uint8Array(await blob.arrayBuffer());
	let binary = '';
	const chunk = 0x8000;
	for (let index = 0; index < buffer.length; index += chunk) {
		binary += String.fromCharCode(...buffer.subarray(index, index + chunk));
	}
	return btoa(binary);
}

/** The page context every capture of a tab carries. */
export interface CaptureContext {
	tabId: string;
	deviceSize: DeviceSize;
	deviceModel: string | null;
	viewport: { width: number; height: number };
}

export async function captureScreenshot(
	context: CaptureContext,
	target: ScreenshotTarget,
	format: ScreenshotFormat,
	quality: number
): Promise<ScreenshotImage> {
	const result = await ws.http(
		'preview:browser-screenshot',
		{ tabId: context.tabId, target, format, quality: format === 'jpeg' ? quality : undefined },
		CAPTURE_TIMEOUT_MS
	);
	return {
		blob: base64ToBlob(result.image.data, result.image.mimeType),
		width: result.image.width,
		height: result.image.height,
		meta: {
			url: result.url,
			title: result.title,
			deviceSize: context.deviceSize,
			deviceModel: context.deviceModel,
			viewport: context.viewport,
			mode: target.kind,
			capturedAt: Date.now()
		}
	};
}

/** The page as it lays out on each device, captured without touching the tab. */
export async function captureResponsive(
	tabId: string,
	devices: Exclude<DeviceSize, 'responsive'>[],
	format: ScreenshotFormat,
	quality: number
): Promise<ScreenshotImage[]> {
	const result = await ws.http(
		'preview:browser-screenshot-responsive',
		{ tabId, devices, format, quality: format === 'jpeg' ? quality : undefined },
		RESPONSIVE_TIMEOUT_MS
	);
	const capturedAt = Date.now();
	return result.shots.map((shot) => ({
		blob: base64ToBlob(shot.image.data, shot.image.mimeType),
		width: shot.image.width,
		height: shot.image.height,
		meta: {
			url: result.url,
			title: result.title,
			deviceSize: shot.deviceSize as DeviceSize,
			deviceModel: shot.deviceModel,
			viewport: shot.viewport,
			mode: 'device',
			capturedAt
		}
	}));
}

export async function elementAt(tabId: string, x: number, y: number, depth: number): Promise<PickedElement | null> {
	const result = await ws.http('preview:browser-screenshot-element-at', { tabId, x, y, depth }, 5000);
	return result.element;
}

// ── Delivery ──────────────────────────────────────────────────────────
// The clipboard and the Downloads folder are shared with every other image
// in the app: see $frontend/utils/image-clipboard.

export function canvasToBlob(canvas: HTMLCanvasElement, format: ScreenshotFormat, quality: number): Promise<Blob> {
	return new Promise((resolve, reject) => {
		canvas.toBlob(
			(blob) => (blob ? resolve(blob) : reject(new Error('The image could not be encoded'))),
			format === 'jpeg' ? 'image/jpeg' : 'image/png',
			format === 'jpeg' ? quality / 100 : undefined
		);
	});
}

/** Whether there is a chat open to attach to. */
export function hasOpenChat(): boolean {
	return !!sessionState.currentSession?.id;
}

export async function saveToProject(
	blob: Blob,
	fileName: string,
	folder: string
): Promise<{ path: string; folder: string; git: GitIgnoreState }> {
	return ws.http(
		'preview:browser-screenshot-save',
		{
			fileName,
			data: await blobToBase64(blob),
			mimeType: blob.type === 'image/jpeg' ? 'image/jpeg' : 'image/png',
			folder
		},
		CAPTURE_TIMEOUT_MS
	);
}

export async function ignoreFolder(folder: string): Promise<GitIgnoreState> {
	const result = await ws.http('preview:browser-screenshot-ignore-folder', { folder }, 15_000);
	return result.git;
}

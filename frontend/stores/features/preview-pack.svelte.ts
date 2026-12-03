/**
 * Whether the preview pack — File Viewer's less common renderers — is on the
 * server, and installing or removing it (backend/preview-pack). Settings →
 * Stack manages it; a preview that needs it links there.
 *
 * In development every renderer is served from node_modules, so the pack
 * counts as bundled without asking.
 */

import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';

export type PreviewPackState = 'bundled' | 'missing' | 'installing' | 'installed' | 'failed';

interface PreviewPackStatus {
	state: PreviewPackState;
	version: string;
	receivedBytes: number;
	totalBytes: number | null;
	error: string | null;
	location: string | null;
}

const initial: PreviewPackStatus = {
	state: import.meta.env.DEV ? 'bundled' : 'missing',
	version: '',
	receivedBytes: 0,
	totalBytes: null,
	error: null,
	location: null
};

export const previewPackState = $state<{ status: PreviewPackStatus; loaded: boolean }>({
	status: initial,
	loaded: import.meta.env.DEV
});

/** Whether a file that needs the pack can be drawn now. */
export function isPreviewPackReady(): boolean {
	const state = previewPackState.status.state;
	return state === 'bundled' || state === 'installed';
}

let loading: Promise<void> | null = null;

/** Fetch the status once; later changes arrive as events. */
export function loadPreviewPackStatus(): Promise<void> {
	if (previewPackState.loaded) return Promise.resolve();
	loading ??= ws
		.http('preview-pack:status', {})
		.then((status) => {
			previewPackState.status = status;
			previewPackState.loaded = true;
		})
		.catch((error) => {
			debug.error('file', 'Could not read the preview pack status', error);
		})
		.finally(() => {
			loading = null;
		});
	return loading;
}

export async function installPreviewPack(): Promise<void> {
	previewPackState.status = { ...previewPackState.status, state: 'installing', error: null, receivedBytes: 0 };
	try {
		previewPackState.status = await ws.http('preview-pack:install', {});
	} catch (error) {
		previewPackState.status = {
			...previewPackState.status,
			state: 'failed',
			error: error instanceof Error ? error.message : 'The install failed'
		};
	}
}

export async function removePreviewPack(): Promise<void> {
	try {
		previewPackState.status = await ws.http('preview-pack:remove', {});
	} catch (error) {
		debug.error('file', 'Could not remove the preview pack', error);
	}
}

ws.on('preview-pack:status', (status) => {
	previewPackState.status = status;
	previewPackState.loaded = true;
});

/**
 * Preview pack routes — whether File Viewer's less common renderers are on
 * this server, and installing them (backend/preview-pack).
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { getPreviewPackStatus, installPreviewPack, removePreviewPack } from '$backend/preview-pack';

const STATUS = t.Object({
	state: t.Union([
		t.Literal('bundled'),
		t.Literal('missing'),
		t.Literal('installing'),
		t.Literal('installed'),
		t.Literal('failed')
	]),
	version: t.String(),
	receivedBytes: t.Number(),
	totalBytes: t.Union([t.Number(), t.Null()]),
	error: t.Union([t.String(), t.Null()]),
	location: t.Union([t.String(), t.Null()])
});

export const previewPackRouter = createRouter()
	.http('preview-pack:status', { data: t.Object({}), response: STATUS }, async () => getPreviewPackStatus())

	/** Starts the install and answers at once; progress arrives as `preview-pack:status` events. */
	.http('preview-pack:install', { data: t.Object({}), response: STATUS }, async () => {
		void installPreviewPack();
		return getPreviewPackStatus();
	})

	.http('preview-pack:remove', { data: t.Object({}), response: STATUS }, async () => removePreviewPack())

	.emit('preview-pack:status', STATUS);

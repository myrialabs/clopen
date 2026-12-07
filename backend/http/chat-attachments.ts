/**
 * HTTP routes for chat attachments.
 *
 * Attachments used to travel inside the chat message as base64 over the
 * WebSocket: a third bigger on the wire, held whole in memory at both ends,
 * with no progress until it landed — which is why they were capped at 20 MB.
 * The message box now uploads each file here as it is attached, streamed to
 * disk while it is hashed, and the message names the stored file by its hash
 * (see backend/chat/attachment-store.ts). Nothing caps the size but the disk.
 *
 *   POST /api/chat/attachments?size=<bytes>   raw body       → { blob, size }
 *   POST /api/chat/attachments/folder         { name, entries } → { blob, size, count }
 *   GET  /api/chat/attachments/<blob>?type=&name=  the stored original
 *
 * Auth: `Authorization: Bearer <session-token>`, as for the file routes.
 */

import { Elysia } from 'elysia';
import { debug } from '$shared/utils/logger';
import { blobPath, hasBlob, isBlobId, putBlobStream, putFolder, type FolderEntry } from '$backend/chat/attachment-store';
import { authenticateRequest } from './bearer-auth';

/** The response for a caller who may not use these routes, or null. */
function refuse(request: Request): Response | null {
	try {
		authenticateRequest(request);
		return null;
	} catch (failure) {
		const status = (failure as { status?: number }).status ?? 401;
		return new Response(failure instanceof Error ? failure.message : 'Unauthorized', { status });
	}
}

function statusFor(error: unknown): number {
	return error instanceof Error && /disk space/i.test(error.message) ? 507 : 400;
}

export const chatAttachmentsRoute = new Elysia()
	.post('/api/chat/attachments', async ({ request, query }) => {
		const denied = refuse(request);
		if (denied) return denied;
		const size = Number(typeof query.size === 'string' ? query.size : NaN);
		if (!Number.isSafeInteger(size) || size < 0) return new Response('Invalid size query parameter', { status: 400 });
		if (!request.body) return new Response('Request body is empty', { status: 400 });
		try {
			return Response.json(await putBlobStream(request.body, size));
		} catch (error) {
			debug.warn('chat', 'Attachment upload failed:', error);
			return new Response(error instanceof Error ? error.message : 'Upload failed', { status: statusFor(error) });
		}
	})
	.post('/api/chat/attachments/folder', async ({ request }) => {
		const denied = refuse(request);
		if (denied) return denied;
		try {
			const body = (await request.json()) as { name?: unknown; entries?: unknown };
			if (typeof body.name !== 'string' || !Array.isArray(body.entries)) {
				return new Response('Expected { name, entries }', { status: 400 });
			}
			const entries = (body.entries as Array<Record<string, unknown>>).map((entry): FolderEntry => ({
				path: String(entry.path ?? ''),
				blob: String(entry.blob ?? ''),
				size: Number(entry.size ?? 0),
				mediaType: String(entry.mediaType ?? '')
			}));
			return Response.json(putFolder(body.name, entries));
		} catch (error) {
			debug.warn('chat', 'Attaching a folder failed:', error);
			return new Response(error instanceof Error ? error.message : 'Could not attach the folder', { status: statusFor(error) });
		}
	})
	.get('/api/chat/attachments/:blob', ({ request, params, query }) => {
		const denied = refuse(request);
		if (denied) return denied;
		if (!isBlobId(params.blob) || !hasBlob(params.blob)) return new Response('Not found', { status: 404 });
		const file = Bun.file(blobPath(params.blob));
		const type = typeof query.type === 'string' && query.type ? query.type : 'application/octet-stream';
		const name = typeof query.name === 'string' && query.name ? query.name : params.blob;
		return new Response(file.stream(), {
			headers: {
				'Content-Type': type,
				'Content-Length': String(file.size),
				'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
				// Stored files never change.
				'Cache-Control': 'private, max-age=31536000, immutable'
			}
		});
	});

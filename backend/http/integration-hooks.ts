/**
 * `POST /api/integrations/hooks/<provider>` — the only unauthenticated route
 * Clopen exposes on purpose.
 *
 * `parse: 'none'` is load-bearing. Elysia would otherwise parse the body for us
 * and the handler would only ever see a re-serialised copy, whose bytes are not
 * the bytes the provider signed. Reading `request.arrayBuffer()` ourselves is
 * the only way to verify a signature honestly.
 *
 * The policy — deny by default, uniform 404s, size cap before parsing, replay
 * rejection, rate limit — lives in `backend/integrations/webhooks/gateway.ts`.
 * This file is the transport.
 */

import { Elysia } from 'elysia';

import { handleInboundDelivery, MAX_BODY_BYTES } from '$backend/integrations';
import { debug } from '$shared/utils/logger';

/** The body, or null as soon as it is longer than `limit`. */
export async function readUpTo(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
	if (!body) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return new Uint8Array(Buffer.concat(chunks));
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
}

export const integrationHooksRoute = new Elysia()
	.post('/api/integrations/hooks/:provider', async ({ params, request }) => {
		// Cap on the declared length first — cheap, and it rejects the obvious
		// case before a single byte is read.
		const declared = Number(request.headers.get('content-length') ?? '0');
		if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
			debug.warn('integrations', `Rejected oversized ${params.provider} delivery (${declared} bytes)`);
			return new Response('Not found', { status: 404 });
		}

		// And again while reading: `content-length` is a claim, and a chunked
		// request carries none. Reading stops at the limit instead of holding
		// whatever a stranger keeps sending in memory.
		const raw = await readUpTo(request.body, MAX_BODY_BYTES);
		if (!raw) {
			debug.warn('integrations', `Rejected oversized ${params.provider} delivery`);
			return new Response('Not found', { status: 404 });
		}

		return handleInboundDelivery(params.provider, raw, request.headers);
	}, {
		parse: 'none'
	});

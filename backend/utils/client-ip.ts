/**
 * Client IP and access resolution — one canonical place for both HTTP and
 * WebSocket paths. The decisions themselves live in `backend/auth/access.ts`;
 * this module only knows where each transport keeps the headers and the
 * socket address.
 *
 * Audit trails want the real client IP or nothing (null), so the connection/
 * request helpers return `string | undefined`. Callers that need a stable,
 * non-null key (e.g. rate-limit buckets) fall back to a sentinel at the call
 * site — see `ws.getRemoteAddress`.
 */

import type { WSConnection } from '$shared/utils/ws-server';
import { resolveAccess, isDirectLoopback, type AccessContext } from '$backend/auth/access';

/** Structural subset of Bun's `Server` — just socket-address lookup, so we
 *  avoid coupling to its generic `Server<WebSocketData>` signature. */
type RequestIpResolver = { requestIP(request: Request): { address: string } | null };

/**
 * Client IP for an HTTP request: what a trusted proxy reported, else the
 * socket address. Undefined when neither resolves.
 */
export function clientIpFromRequest(request: Request, server: RequestIpResolver | null): string | undefined {
	return resolveAccess(request.headers, server?.requestIP(request)?.address).clientIp;
}

/** Whether an HTTP request comes straight from this machine (see `isDirectLoopback`). */
export function isDirectLoopbackRequest(request: Request, server: RequestIpResolver | null): boolean {
	return isDirectLoopback(request.headers, server?.requestIP(request)?.address);
}

/**
 * Access for a WebSocket connection, from the upgrade request's headers (kept
 * by Elysia on `data.headers`) and the socket's address. A connection with
 * neither — a virtual one — is never local.
 */
export function accessFromConnection(conn: WSConnection): AccessContext {
	const raw = (conn as unknown as { raw?: { remoteAddress?: string } }).raw;
	const recorded = (conn as unknown as { data?: { headers?: Record<string, string | undefined> } }).data?.headers;
	const headers = new Headers();
	for (const [name, value] of Object.entries(recorded ?? {})) {
		if (typeof value === 'string') headers.set(name, value);
	}
	if (!recorded) return { local: false, clientIp: raw?.remoteAddress ?? undefined };
	return resolveAccess(headers, raw?.remoteAddress ?? undefined);
}

/** Client IP for a WebSocket connection, or undefined when unavailable. */
export function clientIpFromConnection(conn: WSConnection): string | undefined {
	return accessFromConnection(conn).clientIp;
}

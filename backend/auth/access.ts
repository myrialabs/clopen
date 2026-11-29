/**
 * Where a request comes from — the one place that decides it.
 *
 * Two answers, both read from the request itself:
 *
 * - **local**: the browser runs on the machine Clopen runs on, and is the
 *   user's own tab. No Login applies only to these. All four must hold:
 *     1. the socket comes from loopback;
 *     2. no proxy sits in between — a reverse proxy on the same machine also
 *        connects from loopback, so loopback alone would let the whole
 *        internet in (any forwarding header disqualifies);
 *     3. the Host header names this machine — a public hostname (a tunnel, a
 *        DNS-rebinding page) is not local even when its traffic arrives on
 *        loopback;
 *     4. the Origin, when a browser sends one, is that same local address — a
 *        page on another site opening a socket to localhost sends its own
 *        Origin, and would otherwise drive a No Login Clopen.
 * - **clientIp**: who to rate-limit and record. Forwarding headers are only
 *   believed from a peer that can be a proxy — loopback or a private address
 *   (the reverse proxy on the same host or network). From anything else they
 *   are whatever the client chose to send.
 */

const FORWARDING_HEADERS = [
	'forwarded',
	'x-forwarded-for',
	'x-forwarded-host',
	'x-forwarded-proto',
	'x-real-ip',
	'cf-connecting-ip',
	'true-client-ip'
];

export interface AccessContext {
	/** The user's own browser on this machine — see the module comment. */
	local: boolean;
	/** The client's address, through a trusted proxy if there is one. */
	clientIp: string | undefined;
}

/** Strip an IPv4-mapped IPv6 prefix (`::ffff:127.0.0.1`). */
function plainIp(ip: string): string {
	const lower = ip.trim().toLowerCase();
	return lower.startsWith('::ffff:') && lower.includes('.') ? lower.slice(7) : lower;
}

export function isLoopbackIp(ip: string | undefined): boolean {
	if (!ip) return false;
	const value = plainIp(ip);
	return value === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

/** Loopback, RFC 1918, CGNAT/Tailscale, link-local, and IPv6 unique-local / link-local. */
export function isPrivateIp(ip: string | undefined): boolean {
	if (!ip) return false;
	const value = plainIp(ip);
	if (isLoopbackIp(value)) return true;
	if (/^10\./.test(value) || /^192\.168\./.test(value) || /^169\.254\./.test(value)) return true;
	if (/^172\.(1[6-9]|2\d|3[01])\./.test(value)) return true;
	if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(value)) return true;
	return /^f[cd][0-9a-f]{2}:/.test(value) || /^fe[89ab][0-9a-f]:/.test(value);
}

/** The hostname of a Host header or URL authority, without port or brackets. */
export function hostnameOf(authority: string): string {
	const value = authority.trim().toLowerCase();
	if (value.startsWith('[')) return value.slice(1, value.indexOf(']'));
	const colons = value.split(':').length - 1;
	return colons === 1 ? value.slice(0, value.indexOf(':')) : value;
}

/** A name that can only mean this machine. */
export function isLocalHostname(hostname: string): boolean {
	const value = hostname.toLowerCase();
	return value === 'localhost' || value.endsWith('.localhost') || isLoopbackIp(value);
}

export function hasForwardingHeaders(headers: Headers): boolean {
	return FORWARDING_HEADERS.some((name) => headers.has(name));
}

/** Leftmost address a trusted proxy reported, if any. */
function forwardedClientIp(headers: Headers): string | undefined {
	const forwardedFor = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
	if (forwardedFor) return forwardedFor;
	const single = headers.get('cf-connecting-ip') ?? headers.get('x-real-ip') ?? headers.get('true-client-ip');
	if (single?.trim()) return single.trim();
	const forwarded = headers.get('forwarded')?.match(/for="?\[?([^\]";,]+)/i)?.[1];
	return forwarded?.trim() || undefined;
}

/**
 * Decide a request's access from its headers and the socket's address.
 * Pure: the caller supplies `socketIp` (Bun's `server.requestIP()`, or a
 * WebSocket's `remoteAddress`).
 */
export function resolveAccess(headers: Headers, socketIp: string | undefined): AccessContext {
	const host = headers.get('host');
	const origin = headers.get('origin');
	let originIsLocal = true;
	if (origin) {
		try {
			const url = new URL(origin);
			originIsLocal = isLocalHostname(hostnameOf(url.host)) && url.host === host?.toLowerCase();
		} catch {
			originIsLocal = false;
		}
	}
	const local = isLoopbackIp(socketIp)
		&& !hasForwardingHeaders(headers)
		&& !!host && isLocalHostname(hostnameOf(host))
		&& originIsLocal;

	const viaProxy = isPrivateIp(socketIp) ? forwardedClientIp(headers) : undefined;
	return { local, clientIp: viaProxy ?? (socketIp ? plainIp(socketIp) : undefined) };
}

/**
 * The weaker test HTTP routes use: loopback with no proxy in between. Their
 * requests carry a bearer token, which a page on another site cannot attach,
 * so Host and Origin add nothing — and the dev server's `/api` proxy rewrites
 * Host, which would fail them.
 */
export function isDirectLoopback(headers: Headers, socketIp: string | undefined): boolean {
	return isLoopbackIp(socketIp) && !hasForwardingHeaders(headers);
}

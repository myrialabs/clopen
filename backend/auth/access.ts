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
 *
 *   Even a real proxy passes on what the visitor sent: the usual nginx line
 *   (`$proxy_add_x_forwarded_for`) appends the address it saw to whatever the
 *   header already held. So the list is read from the right — the end our own
 *   proxy wrote — skipping private addresses (proxies behind the first one).
 *   The left end is the visitor's to make up, and believing it would let
 *   anyone walk around the sign-in limits and the address list.
 *   With another proxy in front that has a public address (Cloudflare before
 *   nginx), `CLOPEN_PROXY_HOPS` says how many there are.
 *
 *   A private peer is not always the proxy: someone on the same network, or a
 *   visitor Docker shows as its own gateway, looks the same and could name any
 *   address. `CLOPEN_TRUSTED_PROXIES` (addresses or ranges) names the proxies:
 *   only they are believed, and only they are skipped in the list.
 */

import { plainIp } from './ip-address';
import { contains, parseRange, type Range } from './ip-range';

export { plainIp };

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

/** An address from a forwarding header, without quotes, brackets or port. */
function forwardedAddress(value: string): string {
	const text = value.trim().replace(/^"|"$/g, '');
	if (text.startsWith('[')) return plainIp(text.slice(1).split(']')[0]);
	return plainIp(/^[\d.]+:\d+$/.test(text) ? text.slice(0, text.indexOf(':')) : text);
}

/** `CLOPEN_PROXY_HOPS`: how many proxies stand between the internet and Clopen, if said. */
function configuredProxyHops(): number | undefined {
	const hops = Number(process.env.CLOPEN_PROXY_HOPS);
	return Number.isInteger(hops) && hops > 0 ? hops : undefined;
}

/** `CLOPEN_TRUSTED_PROXIES`: the proxies whose word is taken, or null when not said. */
function namedProxies(): Range[] | null {
	const setting = process.env.CLOPEN_TRUSTED_PROXIES?.trim();
	return setting ? setting.split(',').map(parseRange).filter((range) => range !== null) : null;
}

/** Whether forwarding headers from this peer are believed: a named proxy, or any private address when none is named. */
function isTrustedProxy(socketIp: string | undefined, named: Range[] | null): boolean {
	return named ? !!socketIp && named.some((range) => contains(range, socketIp)) : isPrivateIp(socketIp);
}

/**
 * The visitor in a proxy chain, nearest proxy last — see the module comment.
 * With the proxies named, the first address that is none of them is the
 * visitor, private or not: everything left of it is only what they claimed.
 */
function visitorOf(chain: string[], hops: number | undefined, named: Range[] | null): string | undefined {
	if (hops) return chain[Math.max(0, chain.length - hops)];
	if (named) return chain.findLast((ip) => !named.some((range) => contains(range, ip))) ?? chain[0];
	return chain.findLast((ip) => !isPrivateIp(ip)) ?? chain.at(-1);
}

/** The address a trusted proxy reported, if any. */
function forwardedClientIp(headers: Headers, hops: number | undefined, named: Range[] | null): string | undefined {
	const list = (value: string | null | undefined) => (value ?? '').split(',').map(forwardedAddress).filter(Boolean);
	const chain = list(headers.get('x-forwarded-for'));
	if (chain.length > 0) return visitorOf(chain, hops, named);
	const single = headers.get('cf-connecting-ip') ?? headers.get('x-real-ip') ?? headers.get('true-client-ip');
	if (single?.trim()) return forwardedAddress(single);
	const forwarded = [...(headers.get('forwarded') ?? '').matchAll(/for=("[^"]*"|[^;,\s]+)/gi)].map((match) => forwardedAddress(match[1]));
	return visitorOf(forwarded, hops, named);
}

/**
 * Decide a request's access from its headers and the socket's address.
 * Pure: the caller supplies `socketIp` (Bun's `server.requestIP()`, or a
 * WebSocket's `remoteAddress`).
 */
export function resolveAccess(headers: Headers, socketIp: string | undefined, proxyHops = configuredProxyHops()): AccessContext {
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

	const named = namedProxies();
	const viaProxy = isTrustedProxy(socketIp, named) ? forwardedClientIp(headers, proxyHops, named) : undefined;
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

/**
 * Allowed addresses: when on, Clopen only opens from the listed IP addresses
 * and ranges — signed in or not, so a stolen session is no use elsewhere.
 *
 * Always let through: the browser on the machine Clopen runs on, and paired
 * chat apps (they reach Clopen through the app's own servers). HTTP routes
 * meant for others stay open — see `isOpenPath`. `clopen recover` turns the
 * list off for an owner whose address changed.
 *
 * Which address a visitor has is decided in access.ts.
 */

import { authSecurityQueries } from '$backend/database/queries';
import { debug } from '$shared/utils/logger';
import { isLoopbackIp, plainIp } from './access';

export interface AllowedAddress {
	/** A single address or a CIDR range, normalized. */
	range: string;
	label: string;
}

export interface IpAllowlist {
	enabled: boolean;
	entries: AllowedAddress[];
}

interface Range {
	family: 4 | 6;
	/** The network's leading `prefix` bits. */
	network: bigint;
	prefix: number;
}

const MAX_ENTRIES = 100;

function parseIpv4(text: string): bigint | null {
	const parts = text.split('.');
	if (parts.length !== 4) return null;
	let value = 0n;
	for (const part of parts) {
		if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null;
		value = (value << 8n) | BigInt(part);
	}
	return value;
}

function parseIpv6(text: string): bigint | null {
	const halves = text.split('::');
	if (halves.length > 2) return null;
	const groups = (half: string) => (half === '' ? [] : half.split(':'));
	const head = groups(halves[0]);
	const tail = halves.length === 2 ? groups(halves[1]) : [];
	const missing = 8 - head.length - tail.length;
	if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
	const all = [...head, ...Array<string>(missing).fill('0'), ...tail];
	let value = 0n;
	for (const group of all) {
		if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
		value = (value << 16n) | BigInt(`0x${group}`);
	}
	return value;
}

function parseIp(text: string): { family: 4 | 6; value: bigint } | null {
	const ip = plainIp(text).split('%')[0];
	const v4 = parseIpv4(ip);
	if (v4 !== null) return { family: 4, value: v4 };
	const v6 = parseIpv6(ip);
	return v6 === null ? null : { family: 6, value: v6 };
}

/** An address or CIDR range, or null when it is neither. */
export function parseRange(text: string): Range | null {
	const [address, prefixText, ...rest] = text.trim().split('/');
	if (rest.length > 0) return null;
	const ip = parseIp(address);
	if (!ip) return null;
	const bits = ip.family === 4 ? 32 : 128;
	if (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText)) return null;
	const prefix = prefixText === undefined ? bits : Number(prefixText);
	if (prefix > bits) return null;
	return { family: ip.family, network: ip.value >> BigInt(bits - prefix), prefix };
}

function contains(range: Range, address: string): boolean {
	const ip = parseIp(address);
	if (!ip || ip.family !== range.family) return false;
	return ip.value >> BigInt((ip.family === 4 ? 32 : 128) - range.prefix) === range.network;
}

export function isInRange(range: string, address: string): boolean {
	const parsed = parseRange(range);
	return !!parsed && contains(parsed, address);
}

/**
 * What to list for a visitor's own address. An IPv6 device changes the second
 * half of its address by itself, often daily, so its network (/64) is listed.
 */
export function suggestedRange(address: string): string {
	const ip = parseIp(address);
	if (ip?.family !== 6) return plainIp(address);
	const network = ip.value >> 64n;
	const groups = [48n, 32n, 16n, 0n].map((shift) => ((network >> shift) & 0xffffn).toString(16));
	return `${groups.join(':')}::/64`;
}

/** Parsed list, kept until the stored value changes (`clopen recover` writes it from another process). */
let cache: { key: string; enabled: boolean; ranges: Range[] } = { key: '', enabled: false, ranges: [] };

function current(): typeof cache {
	try {
		const row = authSecurityQueries.getIpAllowlist();
		const key = `${row?.ip_allowlist_enabled ?? 0}:${row?.ip_allowlist ?? '[]'}`;
		if (key !== cache.key) {
			const entries = JSON.parse(row?.ip_allowlist ?? '[]') as AllowedAddress[];
			cache = {
				key,
				enabled: row?.ip_allowlist_enabled === 1,
				ranges: entries.map((entry) => parseRange(entry.range)).filter((range) => range !== null)
			};
		}
	} catch (error) {
		// Runs on every message: keep what was last known rather than throw.
		debug.error('auth', 'The list of allowed addresses could not be read:', error);
	}
	return cache;
}

export function getIpAllowlist(): IpAllowlist {
	const row = authSecurityQueries.getIpAllowlist();
	return { enabled: row?.ip_allowlist_enabled === 1, entries: JSON.parse(row?.ip_allowlist ?? '[]') as AllowedAddress[] };
}

/** The address being turned away, or null when this visitor may come in. */
export function blockedAddress(visitor: { local: boolean; clientIp: string | undefined }): string | null {
	const list = current();
	if (!list.enabled || visitor.local) return null;
	const ip = visitor.clientIp;
	if (ip && list.ranges.some((range) => contains(range, ip))) return null;
	return ip ?? 'unknown';
}

/** Check and store the list. Refuses one that would shut out whoever is saving it. */
export function saveIpAllowlist(userId: string, list: IpAllowlist, visitor: { local: boolean; clientIp: string | undefined }): IpAllowlist {
	if (list.entries.length > MAX_ENTRIES) throw new Error(`List at most ${MAX_ENTRIES} addresses`);
	const entries: AllowedAddress[] = [];
	for (const entry of list.entries) {
		const text = entry.range.trim().toLowerCase();
		const range = parseRange(text);
		if (!range) throw new Error(`"${entry.range}" is not an IP address or range`);
		if (range.prefix === 0) throw new Error('That range covers every address');
		// Loopback is what every visitor looks like behind a proxy that does not
		// say who they are: listing it would let everyone in.
		if (contains(range, '127.0.0.1') || contains(range, '::1')) {
			throw new Error('This computer is always allowed. If this is the address shown for you, your proxy does not pass on visitors\' addresses (see the deploy guide).');
		}
		if (!entries.some((other) => other.range === text)) entries.push({ range: text, label: entry.label.trim().slice(0, 80) });
	}
	if (list.enabled) {
		if (entries.length === 0) throw new Error('Add an address first');
		const ip = visitor.clientIp;
		if (!visitor.local && !(ip && entries.some((entry) => isInRange(entry.range, ip)))) {
			throw new Error(isLoopbackIp(ip)
				? 'Your proxy does not pass on visitors\' addresses, so this cannot be turned on from here (see the deploy guide).'
				: `Your own address (${ip ?? 'unknown'}) is not on the list, so you would be locked out.`);
		}
	}
	authSecurityQueries.setIpAllowlist(userId, list.enabled, JSON.stringify(entries));
	return { enabled: list.enabled, entries };
}

/**
 * HTTP paths that stay open to any address: files shared by link, events from
 * other services (each verifies its own signature), and the health check. The
 * page itself also loads, to say why it does not open. Everything else under
 * /api and /mcp is closed, new routes included.
 */
export function isOpenPath(path: string): boolean {
	if (!/^\/(api|mcp)(\/|$)/i.test(path)) return true;
	return path === '/api/health' || path === '/api/files/shared' || path.startsWith('/api/integrations/hooks/');
}

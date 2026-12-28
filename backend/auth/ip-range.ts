/**
 * IP addresses and CIDR ranges, parsed and compared. Pure, so access.ts can
 * use it without the database the allowed-address list lives in.
 */

import { plainIp } from './ip-address';

export interface Range {
	family: 4 | 6;
	/** The network's leading `prefix` bits. */
	network: bigint;
	prefix: number;
}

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

export function contains(range: Range, address: string): boolean {
	const ip = parseIp(address);
	if (!ip || ip.family !== range.family) return false;
	return ip.value >> BigInt((ip.family === 4 ? 32 : 128) - range.prefix) === range.network;
}

export function isInRange(range: string, address: string): boolean {
	const parsed = parseRange(range);
	return !!parsed && contains(parsed, address);
}

/**
 * The network one visitor's address stands for: the address itself for IPv4,
 * its /64 for IPv6 — every device gets a whole /64, and moves about in it.
 * Anything that is not an address comes back as it is.
 */
export function networkOf(address: string): string {
	const ip = parseIp(address);
	if (!ip) return address;
	if (ip.family === 4) return plainIp(address);
	const network = ip.value >> 64n;
	const groups = [48n, 32n, 16n, 0n].map((shift) => ((network >> shift) & 0xffffn).toString(16));
	return `${groups.join(':')}::/64`;
}

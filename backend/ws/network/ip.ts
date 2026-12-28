/**
 * LAN IP check — is this address already in use?
 *
 * Two very different questions hide behind one, and the answer has to say
 * which one it answered:
 *
 * - On a segment this machine is attached to, the neighbour table is the
 *   authority. Ping first (it makes the kernel resolve ARP), then read the
 *   table: a MAC means a device holds the address even when it ignores ICMP.
 *   Nothing in the table after a probe means nothing is there.
 * - Across a router — the usual shape once switches in other buildings are on
 *   their own subnet — ARP never leaves the segment, so reachability is the
 *   only evidence: an echo reply, or a host that answers a TCP port (a refusal
 *   counts; something replied).
 *
 * Silence proves nothing on a routed path, so it is reported as `unknown`
 * rather than as a free address.
 */

import { reverse } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';
import type {
	IpUsage,
	LanDiscoveryProgress,
	LanIpEntry,
	LanIpScanReport,
	LanSegment
} from '$shared/types/network';
import { intToIpv4, ipv4ToInt } from '$shared/utils/ip-spec';
import { lookupVendor } from './oui';
import { captureCommand, tcpConnectMs, withTimeout } from './probe';

/** Addresses probed at once: wide enough to finish a /24, narrow enough to behave. */
const CONCURRENCY = 48;

/** A LAN answers in single-digit milliseconds; this is only the give-up point. */
const PING_TIMEOUT_MS = 1000;

/** Slack before the ping process itself is killed. */
const PING_GRACE_MS = 500;

/** Prevent a noisy VPN route table from filling the LAN picker. */
const MAX_ROUTED_SEGMENTS = 32;

/** Shorter than a port scan dial: a live host on the LAN refuses instantly. */
const TCP_PROBE_TIMEOUT_MS = 1200;

/** Ports a device is likely to expose when ICMP is blocked. */
const TCP_PROBE_PORTS = [445, 80, 22];

/** Reverse DNS is a nicety: a slow resolver must not hold the whole report. */
const RDNS_TIMEOUT_MS = 1200;

/** Reverse lookups in flight at once. */
const RDNS_CONCURRENCY = 16;

/** Interface names that carry no LAN of their own: tunnels and virtual bridges. */
const VIRTUAL_INTERFACE =
	/^(?:utun|tun|tap|ppp|wg|feth|ipsec|zt|tailscale|docker|br-|veth|virbr|awdl|llw|anpi|bridge|ap\d|gif|stf)/i;

interface Segment {
	network: number;
	mask: number;
}

interface AttachedSegment extends Segment {
	name: string;
	address: string;
	netmask: string;
	prefix: number;
}

export async function checkLanIps(
	spec: string,
	ips: string[],
	onProgress?: (progress: LanDiscoveryProgress) => void
): Promise<LanIpScanReport> {
	const started = performance.now();
	const segments = attachedSegments();
	const entries: LanIpEntry[] = new Array(ips.length);
	const total = ips.length;
	let cursor = 0;
	let done = 0;
	let found = 0;
	let pingMissing = false;

	async function worker(): Promise<void> {
		while (cursor < ips.length) {
			const index = cursor++;
			const ip = ips[index];
			const local = onAttachedSegment(ip, segments);
			const entryStarted = performance.now();

			const evidence: string[] = [];
			let unreachable = false;
			let replied = false;
			try {
				replied = await pingReplies(ip);
			} catch {
				pingMissing = true;
			}
			if (replied) evidence.push('icmp');

			// ARP cannot cross a router, so a routed address needs a real dial.
			if (!replied && !local) {
				const tcp = await probeTcp(ip);
				if (tcp.evidence) evidence.push(tcp.evidence);
				unreachable = tcp.unreachable;
			}

			entries[index] = {
				ip,
				usage: usageOf(evidence, local, unreachable, pingMissing),
				mac: null,
				hostname: null,
				vendor: null,
				evidence,
				local,
				ms: Math.round(performance.now() - entryStarted)
			};

			done += 1;
			if (evidence.length) found += 1;
			onProgress?.({ done, total, found });
		}
	}

	await Promise.all(
		Array.from({ length: Math.min(CONCURRENCY, ips.length) }, () => worker())
	);

	// The pings are what warmed the neighbour table, so it is read once at the
	// end: a MAC there is the strongest local evidence available.
	const neighbours = await readNeighbours();
	for (const entry of entries) {
		const mac = neighbours.get(entry.ip);
		if (!mac) continue;
		entry.mac = mac;
		entry.vendor = lookupVendor(mac);
		entry.usage = 'in-use';
		if (!entry.evidence.includes('arp')) entry.evidence.push('arp');
	}

	// Only addresses that answered get a reverse lookup — asking about a free
	// address wastes the resolver's time and cannot produce a useful name.
	const answered = entries.filter((entry) => entry.usage === 'in-use');
	await mapBounded(answered, RDNS_CONCURRENCY, async (entry) => {
		entry.hostname = await reverseHostname(entry.ip);
	});

	return {
		spec,
		scanned: entries.length,
		entries,
		inUse: entries.filter((entry) => entry.usage === 'in-use').map((entry) => entry.ip),
		free: entries.filter((entry) => entry.usage === 'free').map((entry) => entry.ip),
		unknown: entries.filter((entry) => entry.usage === 'unknown').map((entry) => entry.ip),
		ms: Math.round(performance.now() - started),
		error: pingMissing
			? 'Ping could not be run, so a silent address is reported as unknown instead of free'
			: null
	};
}

function usageOf(
	evidence: string[],
	local: boolean,
	unreachable: boolean,
	pingMissing: boolean
): IpUsage {
	if (evidence.length > 0) return 'in-use';
	// Without a probe nothing was asked, so nothing can be ruled out.
	if (pingMissing) return 'unknown';
	// On an attached segment a probe reached the wire: no ARP entry, no host.
	if (local || unreachable) return 'free';
	return 'unknown';
}

/** ICMP echo from `ping`, because Node and Bun expose no raw sockets. */
async function pingReplies(ip: string): Promise<boolean> {
	const proc = Bun.spawn(pingArgv(ip), {
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore'
	});
	const timer = setTimeout(() => proc.kill(), PING_TIMEOUT_MS + PING_GRACE_MS);
	try {
		return (await proc.exited) === 0;
	} finally {
		clearTimeout(timer);
	}
}

function pingArgv(ip: string): string[] {
	if (process.platform === 'win32') return ['ping', '-n', '1', '-w', String(PING_TIMEOUT_MS), ip];
	// BSD/macOS counts the wait in milliseconds, Linux in whole seconds.
	if (process.platform === 'darwin') {
		return ['ping', '-n', '-c', '1', '-W', String(PING_TIMEOUT_MS), ip];
	}
	return ['ping', '-n', '-c', '1', '-W', String(Math.ceil(PING_TIMEOUT_MS / 1000)), ip];
}

/**
 * Any answer counts as alive — an open port, or a refusal, which is still a
 * packet from the host. Only a "no route" reply rules the address out.
 */
async function probeTcp(
	ip: string
): Promise<{ evidence: string | null; unreachable: boolean }> {
	const results = await Promise.all(
		TCP_PROBE_PORTS.map(async (port) => {
			try {
				await tcpConnectMs(ip, port, TCP_PROBE_TIMEOUT_MS);
				return { port, outcome: 'open' as const };
			} catch (error) {
				const code = (error as { code?: string } | null)?.code;
				if (code === 'ECONNREFUSED') return { port, outcome: 'refused' as const };
				if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
					return { port, outcome: 'unreachable' as const };
				}
				return { port, outcome: 'silent' as const };
			}
		})
	);

	const open = results.find((result) => result.outcome === 'open');
	if (open) return { evidence: `tcp:${open.port}`, unreachable: false };
	const refused = results.find((result) => result.outcome === 'refused');
	if (refused) return { evidence: `tcp:${refused.port} refused`, unreachable: false };
	return {
		evidence: null,
		unreachable: results.every((result) => result.outcome === 'unreachable')
	};
}

/**
 * Interfaces first, then small private routes known by the OS. A default route
 * cannot tell us which networks sit behind a router; only explicit routes count.
 */
export async function detectLanSegments(): Promise<LanSegment[]> {
	const segments: LanSegment[] = [];
	const seen = new Set<string>();
	const local = collectedSegments().sort(
		(a, b) =>
			Number(isVirtualInterface(a.name)) - Number(isVirtualInterface(b.name)) ||
			a.name.localeCompare(b.name)
	);
	for (const segment of local) {
		const cidr = scanCidrFor(segment.address, segment.network, segment.prefix);
		if (seen.has(cidr)) continue;
		seen.add(cidr);
		segments.push({
			name: segment.name,
			address: segment.address,
			netmask: segment.netmask,
			cidr,
			source: 'interface',
			nextHop: null
		});
	}

	for (const route of await readRoutedNetworks()) {
		if (seen.has(route.cidr) || segments.length >= local.length + MAX_ROUTED_SEGMENTS) continue;
		seen.add(route.cidr);
		const iface = local.find((segment) => segment.name === route.interfaceName);
		segments.push({
			name: route.interfaceName ?? 'Routed subnet',
			address: route.sourceAddress ?? iface?.address ?? '',
			netmask: maskForPrefix(route.prefix),
			cidr: route.cidr,
			source: 'route',
			nextHop: route.nextHop
		});
	}
	return segments;
}

interface RoutedNetwork {
	cidr: string;
	prefix: number;
	nextHop: string | null;
	interfaceName: string | null;
	sourceAddress: string | null;
}

/** Parse only small RFC1918 routes that fit one IP scan. */
export function parseRoutedNetworks(output: string, platform: string): RoutedNetwork[] {
	const routes = new Map<string, RoutedNetwork>();
	const add = (
		destination: string,
		netmask: string | null,
		nextHop: string | null,
		interfaceName: string | null,
		sourceAddress: string | null
	): void => {
		const parsed = parseRouteCidr(destination, netmask);
		if (!parsed || parsed.prefix < 24 || parsed.prefix > 31 || !isPrivateIpv4(parsed.network)) return;
		if (!routes.has(parsed.cidr)) {
			routes.set(parsed.cidr, {
				cidr: parsed.cidr,
				prefix: parsed.prefix,
				nextHop: validIpv4(nextHop) ? nextHop : null,
				interfaceName,
				sourceAddress: validIpv4(sourceAddress) ? sourceAddress : null
			});
		}
	};

	if (platform === 'win32') {
		const row = /^\s*(\d{1,3}(?:\.\d{1,3}){3})\s+(\d{1,3}(?:\.\d{1,3}){3})\s+(\S+)\s+(\d{1,3}(?:\.\d{1,3}){3})\s+\d+\s*$/gm;
		for (const match of output.matchAll(row)) add(match[1], match[2], match[3], null, match[4]);
	} else {
		for (const line of output.split('\n')) {
			const columns = line.trim().split(/\s+/);
			const destination = columns[0];
			if (!destination || destination === 'default' || destination === 'Destination') continue;

			if (platform === 'linux') {
				const nextHop = /\bvia\s+(\S+)/.exec(line)?.[1] ?? null;
				const interfaceName = /\bdev\s+(\S+)/.exec(line)?.[1] ?? null;
				const sourceAddress = /\bsrc\s+(\S+)/.exec(line)?.[1] ?? null;
				add(destination, null, nextHop, interfaceName, sourceAddress);
			} else if (platform === 'darwin') {
				add(destination, null, columns[1] ?? null, columns[3] ?? null, null);
			}
		}
	}

	return [...routes.values()].slice(0, MAX_ROUTED_SEGMENTS);
}

function parseRouteCidr(destination: string, netmask: string | null): {
	cidr: string;
	network: number;
	prefix: number;
} | null {
	const [rawAddress, rawPrefix] = destination.split('/');
	const address = expandIpv4(rawAddress);
	if (!address) return null;
	const value = ipv4ToInt(address);
	if (value === null) return null;

	const prefix = netmask
		? prefixFromMask(ipv4ToInt(netmask))
		: rawPrefix
			? Number(rawPrefix)
			: rawAddress.split('.').length * 8;
	if (prefix === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
	const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
	const network = (value & mask) >>> 0;
	return { cidr: `${intToIpv4(network)}/${prefix}`, network, prefix };
}

/** BSD route tables print network destinations with trailing zero octets omitted. */
function expandIpv4(value: string): string | null {
	const parts = value.split('.');
	if (parts.length < 1 || parts.length > 4) return null;
	const octets = parts.map(Number);
	if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
	while (octets.length < 4) octets.push(0);
	return octets.join('.');
}

function prefixFromMask(mask: number | null): number | null {
	if (mask === null) return null;
	const bits = (mask >>> 0).toString(2).padStart(32, '0');
	if (!/^1*0*$/.test(bits)) return null;
	return bits.indexOf('0') === -1 ? 32 : bits.indexOf('0');
}

function isPrivateIpv4(value: number): boolean {
	const first = (value >>> 24) & 0xff;
	const second = (value >>> 16) & 0xff;
	return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function validIpv4(value: string | null): value is string {
	return value !== null && ipv4ToInt(value) !== null;
}

function maskForPrefix(prefix: number): string {
	return intToIpv4((0xffffffff << (32 - prefix)) >>> 0);
}

async function readRoutedNetworks(): Promise<RoutedNetwork[]> {
	const argv =
		process.platform === 'win32'
			? ['route', 'print', '-4']
			: process.platform === 'darwin'
				? ['netstat', '-rn', '-f', 'inet']
				: ['ip', '-4', 'route', 'show', 'table', 'main'];
	try {
		const result = await captureCommand(argv, 1500);
		return result.timedOut ? [] : parseRoutedNetworks(result.output, process.platform);
	} catch {
		return [];
	}
}

/**
 * The block one run can cover. A wider subnet turns into the /24 around this
 * address, because the scan cap is 256 hosts and a /16 would only fail.
 */
export function scanCidrFor(address: string, network: number, prefix: number): string {
	if (prefix >= 24) return `${intToIpv4(network)}/${prefix}`;
	const value = ipv4ToInt(address) ?? network;
	return `${intToIpv4((value & 0xffffff00) >>> 0)}/24`;
}

function attachedSegments(): Segment[] {
	return collectedSegments().map(({ network, mask }) => ({ network, mask }));
}

function collectedSegments(): AttachedSegment[] {
	const segments: AttachedSegment[] = [];
	for (const [name, addresses] of Object.entries(networkInterfaces())) {
		for (const address of addresses ?? []) {
			if (address.internal || address.family !== 'IPv4') continue;
			const ip = ipv4ToInt(address.address);
			const mask = ipv4ToInt(address.netmask);
			if (ip === null || mask === null) continue;
			segments.push({
				name,
				address: address.address,
				netmask: address.netmask,
				network: (ip & mask) >>> 0,
				mask,
				prefix: ((mask >>> 0).toString(2).match(/1/g) ?? []).length
			});
		}
	}
	return segments;
}

export function isVirtualInterface(name: string): boolean {
	return VIRTUAL_INTERFACE.test(name);
}

/** Reverse-DNS name for an address, or null when there is none / it slow-polls. */
export async function reverseHostname(ip: string): Promise<string | null> {
	try {
		const names = await withTimeout(reverse(ip), RDNS_TIMEOUT_MS, 'reverse DNS');
		const name = names[0]?.trim().replace(/\.$/, '');
		return name ? name : null;
	} catch {
		return null;
	}
}

/** Run an async mapper over `items` with at most `limit` in flight. */
export async function mapBounded<T>(
	items: T[],
	limit: number,
	work: (item: T) => Promise<void>
): Promise<void> {
	let cursor = 0;
	async function worker(): Promise<void> {
		while (cursor < items.length) {
			const item = items[cursor++];
			await work(item);
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

/** True when this machine sits directly on the segment holding `ip`. */
export function isAttachedAddress(ip: string): boolean {
	return onAttachedSegment(ip, attachedSegments());
}

function onAttachedSegment(ip: string, segments: Segment[]): boolean {
	const value = ipv4ToInt(ip);
	if (value === null) return false;
	return segments.some((segment) => ((value & segment.mask) >>> 0) === segment.network);
}

/** Neighbour entries, keyed by address. Tries each command the platform may have. */
export async function readNeighbours(): Promise<Map<string, string>> {
	const table = new Map<string, string>();
	for (const argv of neighbourCommands()) {
		try {
			const proc = Bun.spawn(argv, {
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'ignore'
			});
			const output = await new Response(proc.stdout).text();
			await proc.exited;
			for (const [ip, mac] of parseNeighbourTable(output)) table.set(ip, mac);
			if (table.size > 0) break;
		} catch {
			// A missing binary is not an error here: the next command may exist.
		}
	}
	return table;
}

function neighbourCommands(): string[][] {
	if (process.platform === 'win32') return [['arp', '-a']];
	if (process.platform === 'darwin') return [['arp', '-an']];
	return [
		['ip', 'neigh'],
		['arp', '-an']
	];
}

/**
 * One reader for the three table layouts: `arp -an` (BSD), `ip neigh` (Linux)
 * and `arp -a` (Windows). Every line carries an address and, when it is
 * resolved, a MAC in one of three notations — the rest of the line is noise.
 */
export function parseNeighbourTable(output: string): Map<string, string> {
	const table = new Map<string, string>();
	for (const line of output.split('\n')) {
		const ip = /\b\d{1,3}(?:\.\d{1,3}){3}\b/.exec(line)?.[0];
		const rawMac = /\b(?:[0-9a-f]{1,2}[:-]){5}[0-9a-f]{1,2}\b/i.exec(line)?.[0];
		if (!ip || !rawMac) continue;
		const mac = rawMac
			.split(/[:-]/)
			.map((part) => part.padStart(2, '0').toLowerCase())
			.join(':');
		// Broadcast and the null address are table artefacts, not devices.
		if (mac === 'ff:ff:ff:ff:ff:ff' || mac === '00:00:00:00:00:00') continue;
		table.set(ip, mac);
	}
	return table;
}

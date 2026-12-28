/**
 * LAN discovery — sweep this machine's subnet and name what answered.
 *
 * Only networks the OS already reports as attached/private are swept, so a
 * typo cannot turn one click into a scan of somebody else's address space.
 * ICMP reply or a neighbour-table MAC is evidence of a host; everything else
 * (hostname, vendor, device type) is best-effort enrichment and stays
 * `unknown` when no source can tell.
 */

import { networkInterfaces } from 'node:os';
import type {
	LanDiscoveryEntry,
	LanDiscoveryProgress,
	LanDiscoveryReport,
	LanSegment
} from '$shared/types/network';
import { parseIpSpec } from '$shared/utils/ip-spec';
import { classifyDevice } from './device';
import { detectLanSegments, isAttachedAddress, mapBounded, readNeighbours, reverseHostname } from './ip';
import { lookupVendor } from './oui';

const CONCURRENCY = 32;
const PING_TIMEOUT_MS = 500;
const PING_GRACE_MS = 400;
const RDNS_CONCURRENCY = 16;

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
	if (process.platform === 'darwin') {
		return ['ping', '-n', '-c', '1', '-W', String(PING_TIMEOUT_MS), ip];
	}
	return ['ping', '-n', '-c', '1', '-W', String(Math.ceil(PING_TIMEOUT_MS / 1000)), ip];
}

function ownAddresses(): Set<string> {
	const addresses = new Set<string>();
	for (const list of Object.values(networkInterfaces())) {
		for (const address of list ?? []) {
			if (address.family === 'IPv4') addresses.add(address.address);
		}
	}
	return addresses;
}

export async function discoverLan(
	cidr?: string,
	onProgress?: (progress: LanDiscoveryProgress) => void
): Promise<LanDiscoveryReport> {
	const started = performance.now();
	const segments = await detectLanSegments();
	const requested = cidr?.trim();
	let segment: LanSegment | undefined;
	if (requested) {
		segment = segments.find((entry) => entry.cidr === requested);
		if (!segment) {
			return {
				subnet: null,
				scanned: 0,
				entries: [],
				ms: Math.round(performance.now() - started),
				error: 'Only a local subnet this machine is attached to can be swept'
			};
		}
	} else {
		segment = segments.find((entry) => entry.source === 'interface') ?? segments[0];
	}
	if (!segment) {
		return {
			subnet: null,
			scanned: 0,
			entries: [],
			ms: Math.round(performance.now() - started),
			error: 'No LAN interface to sweep'
		};
	}

	const parsed = parseIpSpec(segment.cidr);
	if (!parsed.ok) {
		return {
			subnet: segment.cidr,
			scanned: 0,
			entries: [],
			ms: Math.round(performance.now() - started),
			error: parsed.error
		};
	}

	const own = ownAddresses();
	const targets = parsed.ips.filter((ip) => !own.has(ip));
	const total = targets.length;
	const answered = new Map<string, number>();
	let cursor = 0;
	let done = 0;
	let pingMissing = false;

	async function worker(): Promise<void> {
		while (cursor < targets.length) {
			const ip = targets[cursor++];
			const probeStarted = performance.now();
			try {
				if (await pingReplies(ip)) {
					answered.set(ip, Math.round(performance.now() - probeStarted));
				}
			} catch {
				pingMissing = true;
			}
			done += 1;
			onProgress?.({ done, total, found: answered.size });
		}
	}

	await Promise.all(
		Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker())
	);

	const neighbours = await readNeighbours();
	const found = new Set<string>([...answered.keys()]);
	if (isAttachedAddress(segment.address)) {
		for (const ip of neighbours.keys()) {
			if (!own.has(ip) && targets.includes(ip)) found.add(ip);
		}
	}

	const entries: LanDiscoveryEntry[] = [...found]
		.map((ip) => {
			const mac = neighbours.get(ip) ?? null;
			const vendor = mac ? lookupVendor(mac) : null;
			return {
				ip,
				mac,
				hostname: null as string | null,
				vendor,
				deviceType: classifyDevice(null, vendor),
				latencyMs: answered.get(ip) ?? null,
				status: answered.has(ip) ? ('up' as const) : ('arp-only' as const)
			};
		})
		.sort((a, b) => compareIp(a.ip, b.ip));

	await mapBounded(entries, RDNS_CONCURRENCY, async (entry) => {
		entry.hostname = await reverseHostname(entry.ip);
		entry.deviceType = classifyDevice(entry.hostname, entry.vendor);
	});

	return {
		subnet: segment.cidr,
		scanned: total,
		entries,
		ms: Math.round(performance.now() - started),
		error: pingMissing
			? 'Ping could not be run, so devices that ignore ARP are missing from this sweep'
			: null
	};
}

function compareIp(a: string, b: string): number {
	return a
		.split('.')
		.map((part) => Number(part))
		.reduce((result, part, index) => {
			if (result !== 0) return result;
			const other = Number(b.split('.')[index] ?? 0);
			return part - other;
		}, 0);
}

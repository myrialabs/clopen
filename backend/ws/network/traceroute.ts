/**
 * Traceroute — one bounded platform traceroute parsed into hops.
 *
 * Each hop keeps what the tool printed: hostname (when resolved), address and
 * one round trip. A `*` row is kept as `timedOut` so a silent hop is visible
 * instead of collapsing the path.
 */

import type { TracerouteHop, TracerouteReport } from '$shared/types/network';
import { parseNetworkTarget } from '$shared/utils/network-target';
import { captureCommand } from './probe';

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_HOPS = 20;

export async function checkTraceroute(rawTarget: string): Promise<TracerouteReport> {
	const started = performance.now();
	const parsed = parseNetworkTarget(rawTarget);
	if (!parsed.ok) {
		return { target: rawTarget.trim(), host: rawTarget.trim(), hops: [], ms: 0, error: parsed.error };
	}
	const host = parsed.host;
	if (host.startsWith('-')) {
		return {
			target: rawTarget.trim(),
			host,
			hops: [],
			ms: Math.round(performance.now() - started),
			error: 'Enter a host name or IP, not a flag'
		};
	}

	const ipv6 = host.includes(':');
	const argv =
		process.platform === 'win32'
			? ['tracert', ...(ipv6 ? ['-6'] : []), '-d', '-h', String(MAX_HOPS), '-w', '1000', host]
			: [ipv6 ? 'traceroute6' : 'traceroute', '-m', String(MAX_HOPS), '-q', '1', '-w', '1', host];

	try {
		const result = await captureCommand(argv, COMMAND_TIMEOUT_MS);
		const hops = parseTraceroute(result.output, process.platform);
		if (hops.length === 0) {
			return {
				target: rawTarget.trim(),
				host,
				hops,
				ms: Math.round(performance.now() - started),
				error: result.timedOut
					? 'Traceroute timed out before any hop answered'
					: 'Traceroute produced no hops'
			};
		}
		return {
			target: rawTarget.trim(),
			host,
			hops,
			ms: Math.round(performance.now() - started),
			error: null
		};
	} catch (error) {
		return {
			target: rawTarget.trim(),
			host,
			hops: [],
			ms: Math.round(performance.now() - started),
			error: error instanceof Error ? error.message : String(error)
		};
	}
}

export function parseTraceroute(output: string, platform: string): TracerouteHop[] {
	const hops: TracerouteHop[] = [];
	for (const line of output.split('\n')) {
		const row = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
		if (!row) continue;
		const hop = Number(row[1]);
		if (!Number.isFinite(hop) || hop < 1) continue;
		const rest = row[2].trim();
		if (!rest) continue;
		if (platform === 'win32') {
			const parsed = parseWindowsHop(hop, rest);
			if (parsed) hops.push(parsed);
			continue;
		}
		const timedOut = /^(\*\s*)+$/.test(rest);
		const ip = /\b(?:\d{1,3}\.){3}\d{1,3}\b/.exec(rest)?.[0] ?? null;
		const named = /^(\S+)\s+\((.+)\)/.exec(rest);
		const hostname = named ? named[1] : ip;
		const resolvedIp = named ? named[2] : ip;
		const rtt = /(\d+(?:\.\d+)?)\s*ms\b/.exec(rest)?.[1];
		hops.push({
			hop,
			host: timedOut ? null : hostname,
			ip: timedOut ? null : resolvedIp,
			rttMs: timedOut || !rtt ? null : Number(rtt),
			timedOut
		});
	}
	return hops;
}

function parseWindowsHop(hop: number, rest: string): TracerouteHop | null {
	if (/request timed out|timed out/i.test(rest)) {
		return { hop, host: null, ip: null, rttMs: null, timedOut: true };
	}
	const ip = /\b(?:\d{1,3}\.){3}\d{1,3}\b/.exec(rest)?.[0] ?? null;
	if (!ip) return null;
	const rtt = /(?:<\s*)?(\d+)\s*ms\b/i.exec(rest)?.[1];
	return {
		hop,
		host: ip,
		ip,
		rttMs: rtt ? Number(rtt) : null,
		timedOut: false
	};
}

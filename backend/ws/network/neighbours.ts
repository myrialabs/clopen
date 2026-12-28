/**
 * ARP / neighbour table — the addresses this machine has recently resolved to a
 * link-layer MAC. ARP never crosses a router, so these entries are the local
 * segments only; that is also what makes a MAC useful evidence of a device.
 */

import type { NeighbourEntry, NeighbourReport } from '$shared/types/network';
import { ipv4ToInt } from '$shared/utils/ip-spec';
import { classifyDevice } from './device';
import { isAttachedAddress, mapBounded, readNeighbours, reverseHostname } from './ip';
import { lookupVendor } from './oui';

export async function checkNeighbours(): Promise<NeighbourReport> {
	const started = performance.now();
	const table = await readNeighbours();
	const entries: NeighbourEntry[] = [...table.entries()]
		.map(([ip, mac]) => ({
			ip,
			mac,
			hostname: null as string | null,
			vendor: lookupVendor(mac),
			deviceType: 'unknown' as NeighbourEntry['deviceType'],
			local: isAttachedAddress(ip)
		}))
		.sort((a, b) => {
			const left = ipv4ToInt(a.ip);
			const right = ipv4ToInt(b.ip);
			if (left !== null && right !== null) return left - right;
			return a.ip.localeCompare(b.ip);
		});
	await mapBounded(entries, 16, async (entry) => {
		entry.hostname = await reverseHostname(entry.ip);
		entry.deviceType = classifyDevice(entry.hostname, entry.vendor);
	});
	return {
		entries,
		ms: Math.round(performance.now() - started),
		error: null
	};
}

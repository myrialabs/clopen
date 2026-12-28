/**
 * DHCP & resolver — what this machine learned from the local network.
 *
 * On macOS the active DHCP packet is readable per interface via
 * `ipconfig getpacket`, and `scutil --dns` lists the resolver order macOS
 * actually uses. Linux gives `/etc/resolv.conf`; DHCP lease files are
 * distro-specific, so that stays empty with a note rather than guessed.
 *
 * The router's full lease table is on the router, not here — this report only
 * shows the lease this machine holds and the resolvers it will ask.
 */

import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import type { DhcpLease, DhcpResolverReport, ResolverEntry } from '$shared/types/network';
import { captureCommand } from './probe';

const COMMAND_TIMEOUT_MS = 2500;

export async function checkDhcpResolver(): Promise<DhcpResolverReport> {
	const started = performance.now();
	const leases: DhcpLease[] = [];
	const resolverOrder: ResolverEntry[] = [];
	const notes: string[] = [];

	try {
		if (process.platform === 'darwin') {
			for (const iface of localIpv4Interfaces()) {
				try {
					const result = await captureCommand(['ipconfig', 'getpacket', iface], COMMAND_TIMEOUT_MS);
					if (result.timedOut) continue;
					const lease = parseIpconfigPacket(result.output, iface);
					if (lease) leases.push(lease);
				} catch {
					// A manual (non-DHCP) interface has no packet to read.
				}
			}
			try {
				const dns = await captureCommand(['scutil', '--dns'], COMMAND_TIMEOUT_MS);
				if (!dns.timedOut) resolverOrder.push(...parseScutilDns(dns.output));
			} catch {
				// scutil is optional; resolv.conf still gives the nameservers.
			}
		} else if (process.platform === 'linux') {
			notes.push('DHCP lease files are distro-specific on Linux; only resolv.conf is read.');
		} else if (process.platform === 'win32') {
			notes.push('Detailed DHCP lease fields are not read on Windows.');
		}

		const resolv = parseResolvConf(await readResolvConf());
		const apipa = localIpv4Interfaces().some((iface) => iface.startsWith('169.254.')) ||
			leases.some((lease) => lease.ipAddress?.startsWith('169.254.'));

		if (apipa) {
			notes.push(
				'This machine has a self-assigned 169.254.x.x address: DHCP did not answer on the link.'
			);
		}
		notes.push("The router's full lease list is not readable from here.");

		return {
			leases,
			resolvConfDns: resolv.dns,
			resolvConfSearch: resolv.search,
			resolverOrder,
			apipa,
			notes,
			ms: Math.round(performance.now() - started),
			error: null
		};
	} catch (error) {
		return {
			leases,
			resolvConfDns: [],
			resolvConfSearch: [],
			resolverOrder,
			apipa: false,
			notes,
			ms: Math.round(performance.now() - started),
			error: error instanceof Error ? error.message : String(error)
		};
	}
}

function localIpv4Interfaces(): string[] {
	const names: string[] = [];
	for (const [name, list] of Object.entries(networkInterfaces())) {
		if ((list ?? []).some((address) => address.family === 'IPv4' && !address.internal)) {
			names.push(name);
		}
	}
	return names;
}

async function readResolvConf(): Promise<string> {
	try {
		return await readFile('/etc/resolv.conf', 'utf8');
	} catch {
		return '';
	}
}

function ipv4List(raw: string | undefined): string[] {
	if (!raw) return [];
	return [...raw.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g)].map((match) => match[0]);
}

function parseLeaseSeconds(raw: string | undefined): number | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	const value = /^0x/i.test(trimmed) ? Number.parseInt(trimmed.slice(2), 16) : Number(trimmed);
	return Number.isFinite(value) && value >= 0 ? value : null;
}

export function parseIpconfigPacket(output: string, iface = ''): DhcpLease | null {
	if (!/BOOTREPLY/i.test(output)) return null;
	const fields = new Map<string, string>();
	for (const line of output.split('\n')) {
		const option = /^([a-z0-9_]+)\s*\(([^)]*)\):\s*(.*)$/i.exec(line.trim());
		if (option) {
			fields.set(option[1].toLowerCase(), option[3].trim());
			continue;
		}
		const plain = /^([a-z0-9_]+)\s*=\s*(.*)$/i.exec(line.trim());
		if (plain) fields.set(plain[1].toLowerCase(), plain[2].trim());
	}
	const ipAddress = fields.get('yiaddr')?.trim() || null;
	if (!ipAddress) return null;
	const searchRaw =
		fields.get('domain_name_search') ?? fields.get('domain_search') ?? fields.get('domain_name') ?? '';
	const domainSearch = searchRaw
		.split(/[\s,]+/)
		.map((entry) => entry.trim())
		.filter(Boolean);
	const messageType = fields.get('dhcp_message_type')?.split(/\s+/)[0] ?? null;
	const serverId = fields.get('server_identifier');
	const routerList = ipv4List(fields.get('router'));
	return {
		iface: iface || null,
		ipAddress,
		subnetMask: ipv4List(fields.get('subnet_mask'))[0] ?? fields.get('subnet_mask')?.trim() ?? null,
		router: routerList[0] ?? null,
		dnsServers: ipv4List(fields.get('domain_name_server')),
		domainSearch,
		leaseSeconds: parseLeaseSeconds(fields.get('lease_time')),
		leaseType: messageType ?? null,
		serverIdentifier: ipv4List(serverId)[0] ?? null
	};
}

export function parseResolvConf(output: string): { dns: string[]; search: string[] } {
	const dns: string[] = [];
	const search: string[] = [];
	for (const raw of output.split('\n')) {
		const line = raw.replace(/[#;].*$/, '').trim();
		if (!line) continue;
		const [key, ...rest] = line.split(/\s+/);
		if (key === 'nameserver' && rest[0]) dns.push(rest[0]);
		if ((key === 'search' || key === 'domain') && rest.length) search.push(...rest);
	}
	return { dns: [...new Set(dns)], search: [...new Set(search)] };
}

export function parseScutilDns(output: string): ResolverEntry[] {
	const entries: ResolverEntry[] = [];
	let current: ResolverEntry | null = null;
	let nameservers: string[] = [];
	let search: string[] = [];
	let index = 0;

	const flush = (): void => {
		if (!current) return;
		current.nameservers = nameservers;
		current.searchDomains = search;
		if (current.order === 0) current.order = index;
		entries.push(current);
		index += 1;
		current = null;
		nameservers = [];
		search = [];
	};

	for (const raw of output.split('\n')) {
		const line = raw.trim();
		const header = /^resolver #(\d+)/.exec(line);
		if (header) {
			flush();
			current = { order: 0, domain: null, nameservers: [], searchDomains: [] };
			continue;
		}
		if (!current) continue;
		const field = /^([a-z_]+(?: [a-z_]+)?(?:\[\d+\])?)\s*:\s*(.*)$/.exec(line);
		if (!field) continue;
		const key = field[1];
		const value = field[2].trim();
		if (key.startsWith('nameserver[')) nameservers.push(value);
		else if (key.startsWith('search domain[')) {
			if (value) search.push(...value.split(/\s+/));
		} else if (key === 'domain') current.domain = value || null;
		else if (key === 'search') {
			if (value) search.push(...value.split(/\s+/));
		} else if (key === 'order') {
			const order = Number(value);
			if (Number.isFinite(order)) current.order = order;
		}
	}
	flush();
	return entries;
}

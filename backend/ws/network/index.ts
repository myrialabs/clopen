/**
 * Network WebSocket router.
 *
 * Read-only probes against a target the user typed, run from this machine:
 * diagnostics (resolve + reach + certificate), DNS records, an HTTP check, a
 * port scan, a LAN address check, the ARP table, interface/public-IP facts, a
 * WHOIS/RDAP lookup, a single ping sample and a bandwidth speed test against
 * Cloudflare's open endpoints. Nothing is stored and nothing here changes
 * state, so every action is named with an idempotent verb and is safe to
 * re-send after a reconnect.
 */

import { t } from 'elysia';
import { createRouter, type WSConnection } from '$shared/utils/ws-server';
import { ws } from '$backend/utils/ws';
import { parseNetworkTarget } from '$shared/utils/network-target';
import { parsePortSpec } from '$shared/utils/port-spec';
import { parseIpSpec } from '$shared/utils/ip-spec';
import type { AutoScheme, LanDiscoveryProgress, NetworkReport, SpeedProgress } from '$shared/types/network';
import { checkCertificates } from './certs';
import { checkDns, checkReach, checkTls, detectWebPort } from './check';
import { checkDhcpResolver } from './dhcp';
import { lookupRecords, resolveAll } from './dns';
import { checkHttp } from './http';
import { checkInterfaces } from './interfaces';
import { checkLanIps, detectLanSegments } from './ip';
import { discoverLan } from './lan-discovery';
import { checkNeighbours } from './neighbours';
import { checkPing } from './ping';
import { checkPorts } from './scan';
import { measureDownload, measureLatency, measureUpload } from './speed';
import { checkTraceroute } from './traceroute';
import { checkWifi } from './wifi';
import { checkWhois } from './whois';

const DNS_TYPES = t.Union([
	t.Literal('A'),
	t.Literal('AAAA'),
	t.Literal('MX'),
	t.Literal('TXT'),
	t.Literal('NS'),
	t.Literal('CNAME'),
	t.Literal('SRV')
]);

const targetField = t.String({ minLength: 1, maxLength: 2048 });

export const networkRouter = createRouter()
	.http(
		'network:check',
		{ data: t.Object({ target: targetField }), response: t.Any() },
		async ({ data }) => {
			const parsed = parseNetworkTarget(data.target);
			if (!parsed.ok) return { report: null, error: parsed.error };

			const started = performance.now();
			const dns = await checkDns(parsed.host);

			// A bare host has no port to follow, so try the web ports and record
			// which one answered — the report must never hide which port ran.
			let port = parsed.port;
			let autoScheme: AutoScheme | null = null;
			let autoError: string | null = null;
			if (parsed.auto) {
				const detected = await detectWebPort(parsed.host);
				port = detected.port;
				autoScheme = detected.scheme;
				autoError = detected.error;
			}

			// Reach and the handshake are independent dials, so they share the wall
			// clock rather than queueing behind each other.
			const [reach, tls] = await Promise.all([
				port === null ? null : checkReach(parsed.host, port),
				port === null ? null : checkTls(parsed.host, port)
			]);

			const report: NetworkReport = {
				target: data.target.trim(),
				host: parsed.host,
				port,
				autoScheme,
				autoError,
				ranAt: new Date().toISOString(),
				totalMs: Math.round(performance.now() - started),
				dns,
				reach,
				tls
			};

			return { report, error: null };
		}
	)
	.http(
		'network:check-dns',
		{
			data: t.Object({ target: targetField, type: DNS_TYPES }),
			response: t.Any()
		},
		async ({ data }) => {
			const parsed = parseNetworkTarget(data.target);
			if (!parsed.ok) return { report: null, error: parsed.error };
			return { report: await lookupRecords(parsed.host, data.type), error: null };
		}
	)
	.http(
		'network:resolve-dns',
		{ data: t.Object({ target: targetField }), response: t.Any() },
		async ({ data }) => {
			const parsed = parseNetworkTarget(data.target);
			if (!parsed.ok) return { report: null, error: parsed.error };
			return { report: await resolveAll(parsed.host), error: null };
		}
	)
	.http(
		'network:check-http',
		{ data: t.Object({ target: targetField }), response: t.Any() },
		async ({ data }) => ({ report: await checkHttp(data.target), error: null })
	)
	.http(
		'network:check-ports',
		{
			data: t.Object({ target: targetField, ports: t.String({ minLength: 1, maxLength: 4096 }) }),
			response: t.Any()
		},
		async ({ data }) => {
			const parsed = parseNetworkTarget(data.target);
			if (!parsed.ok) return { report: null, error: parsed.error };
			const ports = parsePortSpec(data.ports);
			if (!ports.ok) return { report: null, error: ports.error };
			return { report: await checkPorts(parsed.host, ports.ports), error: null };
		}
	)
	.http(
		'network:detect-lan',
		{ response: t.Any() },
		async () => ({ segments: await detectLanSegments(), error: null })
	)
	.http(
		'network:check-ip',
		{ data: t.Object({ spec: t.String({ minLength: 1, maxLength: 512 }) }), response: t.Any() },
		async ({ data, conn }) => {
			const parsed = parseIpSpec(data.spec);
			if (!parsed.ok) return { report: null, error: parsed.error };
			return {
				report: await checkLanIps(data.spec.trim(), parsed.ips, ipProgressListener(conn)),
				error: null
			};
		}
	)
	.http(
		'network:check-neighbours',
		{ response: t.Any() },
		async () => ({ report: await checkNeighbours(), error: null })
	)
	.http(
		'network:check-interfaces',
		{ response: t.Any() },
		async () => ({ report: await checkInterfaces(), error: null })
	)
	.http(
		'network:check-whois',
		{ data: t.Object({ query: t.String({ minLength: 1, maxLength: 512 }) }), response: t.Any() },
		async ({ data }) => ({ report: await checkWhois(data.query), error: null })
	)
	.http(
		'network:check-ping',
		{ data: t.Object({ target: targetField }), response: t.Any() },
		async ({ data }) => ({ report: await checkPing(data.target), error: null })
	)
	.http(
		'network:speed-latency',
		{ response: t.Any() },
		async () => ({ report: await measureLatency(), error: null })
	)
	.http(
		'network:speed-download',
		{ response: t.Any() },
		async ({ conn }) => ({
			report: await measureDownload(progressListener(conn)),
			error: null
		})
	)
	.http(
		'network:speed-upload',
		{ response: t.Any() },
		async ({ conn }) => ({
			report: await measureUpload(progressListener(conn)),
			error: null
		})
	)
	.http(
		'network:discover-lan',
		{
			data: t.Object({ cidr: t.Optional(t.String({ maxLength: 64 })) }),
			response: t.Any()
		},
		async ({ data, conn }) => ({
			report: await discoverLan(data.cidr, lanProgressListener(conn)),
			error: null
		})
	)
	.http(
		'network:check-traceroute',
		{ data: t.Object({ target: targetField }), response: t.Any() },
		async ({ data }) => ({ report: await checkTraceroute(data.target), error: null })
	)
	.http(
		'network:check-wifi',
		{ response: t.Any() },
		async () => ({ report: await checkWifi(), error: null })
	)
	.http(
		'network:check-dhcp',
		{ response: t.Any() },
		async () => ({ report: await checkDhcpResolver(), error: null })
	)
	.http(
		'network:check-certificates',
		{
			data: t.Object({ targets: t.String({ minLength: 1, maxLength: 4096 }) }),
			response: t.Any()
		},
		async ({ data }) => ({ report: await checkCertificates(data.targets), error: null })
	)
	.emit(
		'network:speed-progress',
		t.Object({
			phase: t.Union([t.Literal('download'), t.Literal('upload')]),
			mbps: t.Union([t.Number(), t.Null()]),
			bytes: t.Number(),
			ms: t.Number()
		})
	)
	.emit(
		'network:lan-progress',
		t.Object({
			done: t.Number(),
			total: t.Number(),
			found: t.Number()
		})
	)
	.emit(
		'network:ip-progress',
		t.Object({
			done: t.Number(),
			total: t.Number(),
			found: t.Number()
		})
	);

/** Live readings go to the connection that asked, not to every open window. */
function progressListener(conn: WSConnection) {
	const id = ws.getConnectionId(conn);
	if (!id) return undefined;
	return (progress: SpeedProgress) => {
		ws.emit.connection(id, 'network:speed-progress', progress);
	};
}

function lanProgressListener(conn: WSConnection) {
	const id = ws.getConnectionId(conn);
	if (!id) return undefined;
	return (progress: LanDiscoveryProgress) => {
		ws.emit.connection(id, 'network:lan-progress', progress);
	};
}

function ipProgressListener(conn: WSConnection) {
	const id = ws.getConnectionId(conn);
	if (!id) return undefined;
	return (progress: LanDiscoveryProgress) => {
		ws.emit.connection(id, 'network:ip-progress', progress);
	};
}

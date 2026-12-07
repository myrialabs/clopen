/**
 * Tunnel config & runtime — owns the single `TunnelKit` instance and the
 * `TunnelStore` it auto-saves to (`~/.clopen/tunnel/config.json`). The WS layer
 * reads/writes the store directly and calls `tunnelKit.*` for lifecycle
 * operations (start/stop/create/login/…), so we don't need a separate manager.
 */

import { join } from 'path';
import { readFileSync } from 'fs';
import { TunnelKit, TunnelStore, type ActiveTunnel, type IngressInfo, type RunRecord, type TunnelHealthState, type TunnelType } from '@myrialabs/tunnelkit';
import { getClopenDir } from '../utils/paths';
import { SERVER_ENV } from '../utils/env';
import { debug } from '$shared/utils/logger';

/**
 * Narrow tunnelkit's `IngressInfo[]` (where `hostname` is optional, to allow
 * catch-all remote rules) to the hostname-bearing rules local tunnels always
 * have — the shape the local WS responses declare.
 */
export function namedIngress(ingress: IngressInfo[]): { hostname: string; service: string }[] {
	return ingress.filter((r): r is { hostname: string; service: string } => typeof r.hostname === 'string');
}

// --- Paths ---

const TUNNEL_DIR = join(getClopenDir(), 'tunnel');

export function getTunnelDir(): string {
	return TUNNEL_DIR;
}

/**
 * The cloudflared processes running detached for the next run to adopt — the
 * records the persistent TunnelKit keeps in `<dataDir>/run/tunnels.json`.
 * TunnelKit does not hand out pids, and only the server's forced exit needs
 * them: it kills everything below it, and a restart must not take the
 * tunnels with it, or a device reaching Clopen through one is cut off (a
 * quick tunnel would even come back on a new address).
 */
export function detachedTunnelPids(): number[] {
	try {
		const records = JSON.parse(readFileSync(join(TUNNEL_DIR, 'run', 'tunnels.json'), 'utf-8')) as RunRecord[];
		return Array.isArray(records) ? records.map((record) => record.pid).filter((pid) => Number.isInteger(pid) && pid > 0) : [];
	} catch {
		return [];
	}
}

// --- Shared logger ---

const tunnelLogger = {
	log: (...args: unknown[]) => debug.log('tunnel', ...args),
	warn: (...args: unknown[]) => debug.warn('tunnel', ...args),
	error: (...args: unknown[]) => debug.error('tunnel', ...args)
};

// --- Singleton store + kit ---

export const tunnelStore = new TunnelStore({ dataDir: TUNNEL_DIR, logger: tunnelLogger });

// --- Which tunnels reach Clopen itself ---

/** Ports that reach this Clopen: the server's, and in development Vite's in front of it. */
function clopenPorts(): number[] {
	return [...new Set([SERVER_ENV.PORT, SERVER_ENV.PUBLIC_PORT])];
}

export function isClopenPort(port: number): boolean {
	return clopenPorts().includes(port);
}

export function ingressReachesClopen(ingress: IngressInfo[]): boolean {
	return ingress.some((rule) => isClopenPort(portFromService(rule.service)));
}

export function isClopenTunnel(t: Pick<ActiveTunnel, 'type' | 'service' | 'ingress'>): boolean {
	return t.type === 'quick' ? isClopenPort(portFromService(t.service)) : ingressReachesClopen(t.ingress ?? []);
}

/**
 * Who this server is, for the health check of its own tunnels: /api/health
 * answers with it, so a public URL that answers with anything else — another
 * service now on the port, another Clopen — does not count as reaching us.
 */
export const CLOPEN_INSTANCE = crypto.randomUUID();

/**
 * How long a quick tunnel may be unreachable before it is replaced with a
 * new URL. Cloudflare withdraws a quick tunnel's hostname now and then, and it
 * never comes back; waiting longer only keeps every device locked out.
 */
const QUICK_RECOVER_AFTER_MS = 2 * 60 * 1000;

/**
 * The shared `TunnelKit` instance the WS layer uses.
 *
 * - Saved tunnels (`tunnelStore`): tunnelkit's default `isTunnelKnown`
 *   treats any tunnel in the store as known, so name-conflict recovery won't
 *   delete tunnels we already track.
 * - `persistent`: cloudflared runs detached, so a restart from the UI or after
 *   an update keeps every tunnel — and a quick tunnel its URL. The server
 *   adopts them on start and lets go of them on a restart (backend/index.ts).
 * - `health`: each tunnel is checked from outside (Cloudflare's edge, then its
 *   public URL), so a link that died silently shows as such, and a quick
 *   tunnel whose hostname is gone gets a new one.
 */
export const tunnelKit = new TunnelKit({
	dataDir: TUNNEL_DIR,
	store: tunnelStore,
	logger: tunnelLogger,
	persistent: true,
	health: {
		probe: {
			path: '/api/health',
			verify: async (response, { id }) => {
				const tunnel = tunnelKit.list().find((t) => t.id === id);
				// Someone else's service (a project's dev server): any answer is its own.
				if (!tunnel || !isClopenTunnel(tunnel)) return true;
				const body = await response.json().catch(() => null) as { instance?: string } | null;
				return body?.instance === CLOPEN_INSTANCE;
			}
		},
		quickRecoverAfterMs: QUICK_RECOVER_AFTER_MS
	}
});

// --- ActiveTunnel adapter ---

export interface ActiveTunnelInfo {
	port: number;
	publicUrl: string;
	startedAt: string;
	autoStopMinutes: number;
	type: TunnelType;
	name?: string;
	id?: string;
	ingress?: IngressInfo[];
	/** Number of live edge connections cloudflared has to Cloudflare. */
	connections: number;
	/** Whether its public URL actually reaches it (tunnelkit's health check). */
	health: { state: TunnelHealthState; since: string; detail?: string } | null;
}

/** Recover the local port from a quick tunnel's resolved service URL (Clopen only ever exposes localhost ports). */
export function portFromService(service?: string): number {
	if (!service) return 0;
	try {
		return Number(new URL(service).port) || 0;
	} catch {
		return 0;
	}
}

/** Flatten tunnelkit's `ActiveTunnel` into the UI-facing shape (port extraction, connection count, etc.). */
export function mapActiveTunnel(t: ActiveTunnel): ActiveTunnelInfo {
	return t.type === 'quick'
		? {
				port: portFromService(t.service),
				publicUrl: t.publicUrl,
				startedAt: t.startedAt,
				autoStopMinutes: t.autoStopMinutes ?? 0,
				type: t.type,
				connections: t.connections.length,
				health: healthOf(t)
			}
		: {
				port: 0,
				publicUrl: t.publicUrl,
				startedAt: t.startedAt,
				autoStopMinutes: 0,
				type: t.type,
				name: t.name,
				id: t.id,
				ingress: t.ingress,
				connections: t.connections.length,
				health: healthOf(t)
			};
}

function healthOf(t: ActiveTunnel): ActiveTunnelInfo['health'] {
	return t.health ? { state: t.health.state, since: t.health.since, detail: t.health.detail } : null;
}

/**
 * The port a hosting platform hands the container (Railway, Render, Koyeb…
 * set PORT), opened beside Clopen's own port and passed through to it.
 *
 * Clopen stays on 9141 in the image, so the guide, the health check and a
 * domain pointed at 9141 mean the same port everywhere. A platform's router
 * may send traffic to its own PORT instead (Railway does, for a domain with
 * no target port). Listening on both makes either work with nothing to set.
 *
 * The pass-through reaches Clopen on this machine's network address, never
 * loopback: a loopback connection with no proxy headers counts as the user's
 * own browser on this machine (backend/auth/access.ts), and would let anyone
 * who reaches this port in without signing in. From a private address it is
 * an ordinary remote connection, and the platform's X-Forwarded-For still
 * names the real client.
 *
 * Only in the image (CLOPEN_CONTAINER=1): on a laptop, PORT is whatever the
 * shell happens to carry for some other app.
 */

import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { debug } from '$shared/utils/logger';

const ALL_ADDRESSES = new Set(['0.0.0.0', '::']);

/** The platform's port, when there is one that Clopen doesn't already listen on. */
export function platformPort(ownPort: number, value: string | undefined): number | null {
	if (!value?.trim()) return null;
	const port = Number(value.trim());
	if (!Number.isInteger(port) || port < 1 || port > 65535 || port === ownPort) return null;
	return port;
}

/** This machine's address on its network: IPv4 first, never loopback or link-local. */
export function networkAddress(interfaces = networkInterfaces()): string | null {
	const addresses = Object.values(interfaces).flatMap((list) => list ?? []).filter((entry) => !entry.internal);
	const v4 = addresses.find((entry) => entry.family === 'IPv4' && !entry.address.startsWith('169.254.'));
	if (v4) return v4.address;
	const v6 = addresses.find((entry) => entry.family === 'IPv6' && !/^fe[89ab]/i.test(entry.address));
	return v6?.address ?? null;
}

export interface PortPassThrough {
	port: number;
	close(): Promise<void>;
}

interface PassThroughOptions {
	/** 0 picks a free one (tests). */
	port: number;
	targetHost: string;
	targetPort: number;
	/** How long a port the previous process is still letting go of is waited for. */
	waitMs?: number;
}

function listenOn(server: net.Server, port: number, host: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const onError = (error: Error) => reject(error);
		server.once('error', onError);
		server.listen(port, host, () => {
			server.removeListener('error', onError);
			resolve();
		});
	});
}

/** Every connection on `port` goes to `targetHost:targetPort`, byte for byte (WebSockets too). */
export async function openPassThrough(options: PassThroughOptions): Promise<PortPassThrough> {
	const sockets = new Set<net.Socket>();
	const track = (socket: net.Socket) => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
	};

	const server = net.createServer((client) => {
		const upstream = net.connect({ host: options.targetHost, port: options.targetPort });
		track(client);
		track(upstream);
		client.setNoDelay(true);
		upstream.setNoDelay(true);
		client.pipe(upstream);
		upstream.pipe(client);
		// Either end failing takes the other with it — a half-open pair would
		// hold a connection open forever.
		const drop = () => {
			client.destroy();
			upstream.destroy();
		};
		client.on('error', drop);
		upstream.on('error', drop);
	});

	// A restart: the previous process may still hold the port for a moment.
	const deadline = Date.now() + (options.waitMs ?? 15_000);
	for (;;) {
		try {
			try {
				// `::` is dual-stack; a kernel without IPv6 refuses it.
				await listenOn(server, options.port, '::');
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw error;
				await listenOn(server, options.port, '0.0.0.0');
			}
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() >= deadline) throw error;
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	}

	const address = server.address();
	return {
		port: address && typeof address === 'object' ? address.port : options.port,
		close: () => new Promise<void>((resolve) => {
			for (const socket of sockets) socket.destroy();
			server.close(() => resolve());
		})
	};
}

let active: PortPassThrough | null = null;

/**
 * Open the platform's port, if it set one. The lines say what happened, for
 * the server's output — where someone deploying looks.
 */
export async function openPlatformPort(ownPort: number, host: string): Promise<string[]> {
	if (process.env.CLOPEN_CONTAINER !== '1') return [];
	const port = platformPort(ownPort, process.env.PORT);
	// Taken — by Clopen or by this pass-through: a dev server started in a
	// terminal in Clopen must not try to bind it too.
	delete process.env.PORT;
	if (port === null) return [];
	const useOwn = `Point the platform at port ${ownPort}, or set CLOPEN_PORT=${port}.`;
	if (!ALL_ADDRESSES.has(host)) {
		return [`⚠️ The platform's port ${port} isn't open: Clopen listens on ${host} only. ${useOwn}`];
	}
	const targetHost = networkAddress();
	if (!targetHost) {
		return [`⚠️ The platform's port ${port} isn't open: this machine has no network address to reach Clopen on. ${useOwn}`];
	}
	try {
		active = await openPassThrough({ port, targetHost, targetPort: ownPort });
		debug.log('server', `Platform port ${port} → ${targetHost}:${ownPort}`);
		return [`🔀 Port ${port} (set by the platform) opens Clopen too`];
	} catch (error) {
		return [`⚠️ The platform's port ${port} isn't open: ${error instanceof Error ? error.message : String(error)}. ${useOwn}`];
	}
}

/** The platform's port while it is open — Clopen's own, for the port manager. */
export function openedPlatformPort(): number | null {
	return active?.port ?? null;
}

export async function closePlatformPort(): Promise<void> {
	const current = active;
	active = null;
	await current?.close();
}

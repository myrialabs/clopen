/**
 * The Clopen SSH agent.
 *
 * Terminals, engines and git commands Clopen starts get `SSH_AUTH_SOCK`
 * pointed here, so `ssh` and `git` can use keys from Settings → Git → SSH Keys
 * without any key being copied into `~/.ssh`.
 *
 * It also FORWARDS to the agent Clopen itself was started with (the user's
 * own ssh-agent, 1Password, Secretive…): identities from both are listed, and
 * a signature for a key Clopen does not hold is asked of that agent. Pointing
 * SSH_AUTH_SOCK here therefore never hides a key the user already had.
 *
 * Unix sockets on macOS/Linux, a named pipe on Windows.
 */

import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentProtocol, OpenSSHAgent, type ParsedKey } from 'ssh2';
import { sshKeyQueries } from '$backend/database/queries';
import { getClopenDir } from '$backend/utils/paths';
import { debug } from '$shared/utils/logger';
import type { SshAgentStatus } from '$shared/types/ssh-keys';
import { parsePrivateKey } from './keys';

const require = createRequire(import.meta.url);
// ssh2 signs ECDSA in DER; the agent protocol wants OpenSSH's r/s encoding.
const { convertSignature } = require('ssh2/lib/protocol/utils.js') as {
	convertSignature: (signature: Buffer, keyType: string) => Buffer | false;
};

const UPSTREAM_TIMEOUT_MS = 3_000;
/** macOS caps a unix socket path at 104 bytes. */
const MAX_SOCKET_PATH = 100;

let server: Server | null = null;
let socketPath: string | null = null;
let upstreamSocket: string | null = null;
let lastError: string | null = null;

/** Parsed private keys, keyed by id + updated_at so an edit re-parses. */
const parsedCache = new Map<string, { stamp: string; key: ParsedKey }>();

function pickSocketPath(): string {
	const hash = createHash('sha256').update(getClopenDir()).digest('hex').slice(0, 10);
	if (process.platform === 'win32') return `\\\\.\\pipe\\clopen-ssh-agent-${hash}`;
	const preferred = join(getClopenDir(), 'agent', 'agent.sock');
	return preferred.length <= MAX_SOCKET_PATH ? preferred : join(tmpdir(), `clopen-agent-${hash}.sock`);
}

function pickUpstream(own: string): string | null {
	const fromEnv = process.env.SSH_AUTH_SOCK?.trim();
	if (fromEnv && fromEnv !== own) return fromEnv;
	if (process.platform === 'win32') return '\\\\.\\pipe\\openssh-ssh-agent';
	return null;
}

/** Keys from the store that are offered through the agent. */
function ownKeys(): Array<{ id: string; key: ParsedKey }> {
	const result: Array<{ id: string; key: ParsedKey }> = [];
	const live = new Set<string>();
	for (const row of sshKeyQueries.list()) {
		if (row.agent_enabled !== 1) continue;
		live.add(row.id);
		const cached = parsedCache.get(row.id);
		if (cached && cached.stamp === row.updated_at) {
			result.push({ id: row.id, key: cached.key });
			continue;
		}
		try {
			const key = parsePrivateKey(row.private_key, row.passphrase);
			// The label is what `ssh-add -l` shows, so the user recognises it.
			(key as { comment: string }).comment = row.label;
			parsedCache.set(row.id, { stamp: row.updated_at, key });
			result.push({ id: row.id, key });
		} catch (error) {
			debug.warn('ssh', `Agent skipped key "${row.label}":`, error);
		}
	}
	for (const id of parsedCache.keys()) if (!live.has(id)) parsedCache.delete(id);
	return result;
}

function upstreamIdentities(): Promise<ParsedKey[]> {
	if (!upstreamSocket || (process.platform !== 'win32' && !existsSync(upstreamSocket))) return Promise.resolve([]);
	const agent = new OpenSSHAgent(upstreamSocket);
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve([]), UPSTREAM_TIMEOUT_MS);
		agent.getIdentities((error, keys) => {
			clearTimeout(timer);
			resolve(error || !keys ? [] : (keys as ParsedKey[]));
		});
	});
}

function upstreamSign(pubKey: ParsedKey, data: Buffer, hash: string | undefined): Promise<Buffer | null> {
	if (!upstreamSocket) return Promise.resolve(null);
	const agent = new OpenSSHAgent(upstreamSocket);
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(null), 60_000);
		const done = (error: Error | null | undefined, signature?: Buffer) => {
			clearTimeout(timer);
			resolve(error || !signature ? null : signature);
		};
		if (hash) agent.sign(pubKey, data, { hash: hash as 'sha256' | 'sha512' }, done);
		else agent.sign(pubKey, data, done);
	});
}

function signWith(key: ParsedKey, data: Buffer, hash: string | undefined): Buffer | null {
	const raw = key.sign(data, key.type === 'ssh-rsa' ? (hash ?? 'sha1') : undefined);
	if (!Buffer.isBuffer(raw)) return null;
	if (key.type.startsWith('ecdsa-')) {
		const converted = convertSignature(raw, key.type);
		return converted || null;
	}
	return raw;
}

function handleConnection(socket: Socket): void {
	const protocol = new AgentProtocol(false);
	socket.on('error', () => socket.destroy());
	protocol.on('error', () => socket.destroy());
	socket.pipe(protocol).pipe(socket);

	protocol.on('identities', (req) => {
		void (async () => {
			const own = ownKeys().map((entry) => entry.key);
			const seen = new Set(own.map((key) => key.getPublicSSH().toString('base64')));
			const forwarded = (await upstreamIdentities()).filter((key) => !seen.has(key.getPublicSSH().toString('base64')));
			protocol.getIdentitiesReply(req, [...own, ...forwarded]);
		})().catch(() => protocol.failureReply(req));
	});

	protocol.on('sign', (req, pubKey, data, options) => {
		void (async () => {
			// ParsedKey.equals() compares private against public as unequal, so
			// match on the public blob.
			const wanted = pubKey.getPublicSSH();
			const match = ownKeys().find((entry) => entry.key.getPublicSSH().equals(wanted));
			if (match) {
				const signature = signWith(match.key, data, options.hash);
				if (!signature) return protocol.failureReply(req);
				sshKeyQueries.markUsed(match.id);
				return protocol.signReply(req, signature);
			}
			const signature = await upstreamSign(pubKey, data, options.hash);
			return signature ? protocol.signReply(req, signature) : protocol.failureReply(req);
		})().catch(() => protocol.failureReply(req));
	});
}

export const sshAgent = {
	async start(): Promise<void> {
		if (server) return;
		const path = pickSocketPath();
		upstreamSocket = pickUpstream(path);
		try {
			if (process.platform !== 'win32') {
				await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
				// A socket left by a crashed run would make listen() fail.
				if (existsSync(path)) rmSync(path, { force: true });
			}
			const next = createServer(handleConnection);
			await new Promise<void>((resolve, reject) => {
				next.once('error', reject);
				next.listen(path, () => {
					next.off('error', reject);
					resolve();
				});
			});
			next.on('error', (error) => debug.warn('ssh', 'SSH agent error:', error));
			server = next;
			socketPath = path;
			lastError = null;
			debug.log('ssh', `SSH agent listening at ${path}${upstreamSocket ? ` (forwarding to ${upstreamSocket})` : ''}`);
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			socketPath = null;
			debug.warn('ssh', 'SSH agent could not start; terminals keep the machine agent:', error);
		}
	},

	/** "Clear All Data" deletes the data dir, socket included; bring it back. */
	async restartIfGone(): Promise<void> {
		if (!server || !socketPath || process.platform === 'win32' || existsSync(socketPath)) return;
		this.stop();
		await this.start();
	},

	stop(): void {
		if (!server) return;
		server.close();
		server = null;
		if (socketPath && process.platform !== 'win32') rmSync(socketPath, { force: true });
		socketPath = null;
	},

	/** `SSH_AUTH_SOCK` for a process Clopen starts, or `{}` when the agent is not running. */
	env(): Record<string, string> {
		return socketPath ? { SSH_AUTH_SOCK: socketPath } : {};
	},

	status(): SshAgentStatus {
		return { running: !!socketPath, socketPath, upstreamSocket, error: lastError };
	}
};

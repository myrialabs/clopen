/**
 * `<dataDir>/server.json` — what a running Clopen tells everything else.
 *
 * The server writes it once it listens and removes it when it stops. Readers:
 *
 * - the launcher: `clopen` while one already runs prints its address instead
 *   of starting a second server on the same data;
 * - the server itself, before it opens the database: two servers on one data
 *   directory would both run schedulers and chat bots, and both write SQLite;
 * - `clopen status`, `clopen open`, `clopen update`, and later the desktop app.
 *
 * A file left by a crash is not trusted on its own: the process must still
 * exist AND answer on its port, so a pid reused by another program never
 * makes Clopen think it is running.
 *
 * Builtins only — the launcher imports this (launcher-fingerprint.ts).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RuntimeInfo {
	pid: number;
	/** The process supervising it, when there is one (the core under `clopen`). */
	supervisorPid: number | null;
	/** The `clopen` launcher above that (launcher-protocol.ts): what to stop to stop all of it. */
	launcherPid?: number | null;
	port: number;
	/** The address it was asked to listen on (`localhost`, `0.0.0.0`, `::`…). */
	host: string;
	version: string;
	/** Where to open it on this machine. */
	localUrl: string;
	/** A public https address, when one is known (configured, or `--tunnel`). */
	publicUrl: string | null;
	/** `--tunnel` was asked for — so a missing publicUrl means it is still opening. */
	tunnelRequested?: boolean;
	/** How this Clopen was installed — decides how it updates (backend/update/install-method.ts). */
	installMethod: string;
	/** The launcher it runs under (launcher-fingerprint.ts) — `clopen update` restarts it only when that is unchanged. */
	launcherFingerprint: string | null;
	/** Started by `clopen service` (backend/deploy/service.ts runningAsService). */
	service?: boolean;
	/**
	 * SIGUSR2 makes it update itself — install and restart, after its replying
	 * chats (backend/update/run.ts) — so `clopen update` does not install under
	 * it. Absent on servers from before, which only restart onto what is installed.
	 */
	selfUpdate?: boolean;
	startedAt: string;
}

const FILE = 'server.json';

export function runtimeInfoPath(dataDir: string): string {
	return join(dataDir, FILE);
}

export function readRuntimeInfo(dataDir: string): RuntimeInfo | null {
	const path = runtimeInfoPath(dataDir);
	if (!existsSync(path)) return null;
	try {
		const info = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RuntimeInfo>;
		if (typeof info.pid !== 'number' || typeof info.port !== 'number' || typeof info.localUrl !== 'string') return null;
		return info as RuntimeInfo;
	} catch {
		return null;
	}
}

export function writeRuntimeInfo(dataDir: string, info: RuntimeInfo): void {
	mkdirSync(dataDir, { recursive: true });
	const path = runtimeInfoPath(dataDir);
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

/** Merge fields into this server's own file (a public URL that became known). */
export function updateRuntimeInfo(dataDir: string, patch: Partial<RuntimeInfo>): void {
	const current = readRuntimeInfo(dataDir);
	if (!current || current.pid !== process.pid) return;
	writeRuntimeInfo(dataDir, { ...current, ...patch });
}

/** Remove the file — only if it is this process's, so a successor's is never touched. */
export function clearRuntimeInfo(dataDir: string, pid = process.pid): void {
	const current = readRuntimeInfo(dataDir);
	if (current && current.pid !== pid) return;
	rmSync(runtimeInfoPath(dataDir), { force: true });
}

export function pidExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/**
 * Where to reach a server listening on `host` from this machine. `localhost`
 * is both loopback addresses: on macOS Bun binds it to [::1] only, on Linux
 * usually to 127.0.0.1.
 */
export function probeHosts(host: string | undefined): string[] {
	const value = (host ?? '').trim();
	if (!value || ['localhost', '0.0.0.0', '::', '127.0.0.1', '::1'].includes(value)) return ['127.0.0.1', '[::1]'];
	return [value.includes(':') ? `[${value}]` : value];
}

/**
 * The Clopen running on this data directory, or null. Checked, not assumed:
 * its pid must exist and its port must answer /api/health.
 */
export async function findRunningServer(dataDir: string, timeoutMs = 1500): Promise<RuntimeInfo | null> {
	const info = readRuntimeInfo(dataDir);
	if (!info || info.pid === process.pid || !pidExists(info.pid)) return null;
	const answers = await Promise.all(probeHosts(info.host).map(async (host) => {
		try {
			const response = await fetch(`http://${host}:${info.port}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
			return response.ok;
		} catch {
			return false;
		}
	}));
	return answers.some(Boolean) ? info : null;
}

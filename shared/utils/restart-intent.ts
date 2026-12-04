/**
 * The note a server leaves for its successor when it restarts on purpose.
 *
 * scripts/start.ts normally takes the first free port from CLOPEN_PORT up.
 * On a restart that is wrong twice over: the old process may still be letting
 * go of its port, and the server may have been on a fallback port (9142
 * because 9141 was taken) that the browser tab is connected to. Either way
 * the successor would come up somewhere the tab is not looking. The intent
 * says which port to come back on; start.ts waits for it instead of moving.
 *
 * It names who will start the successor — the `clopen` launcher, which stays
 * while the core below it is replaced, or the supervisor where there is no
 * launcher (supervised-child.ts restartOwner) — and only a server started
 * under that one honours it. Anything else starting in the same data
 * directory — a `clopen --port 9300` typed right after, a second instance —
 * must not be pulled onto another server's port.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RestartIntent {
	port: number;
	/** The launcher (or supervisor) whose next server this is for. */
	supervisorPid: number;
	/** When it was written (ms epoch) — a stale note from a crash is ignored. */
	at: number;
}

const FILE = 'restart-intent.json';
const MAX_AGE_MS = 60_000;

export function writeRestartIntent(dataDir: string, port: number, supervisorPid: number): void {
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(join(dataDir, FILE), JSON.stringify({ port, supervisorPid, at: Date.now() } satisfies RestartIntent));
}

/**
 * The intent left for this process — started by `supervisorPid` — or null when
 * there is none, it is too old, or it is for someone else. A stale or broken
 * intent is removed; a valid one stays until the server is listening again
 * (clearRestartIntent), so a successor that fails to start and is retried by
 * the supervisor still comes back on the same port.
 */
export function readRestartIntent(dataDir: string, supervisorPid: number, now = Date.now()): RestartIntent | null {
	const path = join(dataDir, FILE);
	if (!existsSync(path)) return null;
	let intent: Partial<RestartIntent>;
	try {
		intent = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RestartIntent>;
	} catch {
		rmSync(path, { force: true });
		return null;
	}
	if (typeof intent.port !== 'number' || typeof intent.at !== 'number' || typeof intent.supervisorPid !== 'number') {
		rmSync(path, { force: true });
		return null;
	}
	if (now - intent.at > MAX_AGE_MS) {
		rmSync(path, { force: true });
		return null;
	}
	if (!(supervisorPid > 0) || intent.supervisorPid !== supervisorPid) return null;
	return { port: intent.port, supervisorPid: intent.supervisorPid, at: intent.at };
}

/**
 * Called once the server is listening: the restart the intent was for is over.
 * Only an intent for this server's supervisor is removed — another instance on
 * the same data directory may be in the middle of its own restart.
 */
export function clearRestartIntent(dataDir: string, supervisorPid: number): void {
	const path = join(dataDir, FILE);
	if (!existsSync(path)) return;
	try {
		const intent = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RestartIntent>;
		if (intent.supervisorPid !== supervisorPid) return;
	} catch {
		// Unreadable: nobody can use it.
	}
	rmSync(path, { force: true });
}

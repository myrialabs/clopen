/**
 * Restarting the server from the UI, so an update finishes without the user
 * going back to the terminal where they ran `clopen`.
 *
 * It works because the server runs under the launcher's supervisor: the server
 * exits with RESTART_EXIT_CODE, the supervisor starts it again from the files
 * on disk — the new version — and every open tab reloads once it sees the new
 * version (frontend/stores/ui/update.svelte.ts). It is offered only when that
 * is actually what will happen:
 *
 * - `unsupervised`: nothing would start the server again (`bun run dev`, a
 *   custom setup).
 * - `launcher-unknown`: the launcher did not say what it runs, so whether the
 *   update changed it cannot be told.
 * - `launcher-changed`: the update changes the launcher itself, which only a
 *   manual restart of `clopen` replaces (shared/utils/launcher-fingerprint.ts).
 * - `bun-outdated`: the new version needs a newer Bun than the one running;
 *   restarting would only crash-loop until the supervisor gives up.
 *
 * What comes back is an ordinary start: scripts/start.ts, then backend/index.ts,
 * which runs pending migrations and seeders before it opens the port — exactly
 * as when `clopen` is run by hand. A start held up by a long migration is not a
 * failure, so the tab never tells the user to stop Clopen; it keeps waiting.
 *
 * Tunnels stop with the server and are not started again, so the browser also
 * withholds Restart now from a device that reaches Clopen through one
 * (`tunnelHosts`) — that device would have no way back.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSupervised, supervisorPid } from '$shared/utils/supervised-child';
import { LAUNCHER_FINGERPRINT_ENV, computeLauncherFingerprint } from '$shared/utils/launcher-fingerprint';
import { writeRestartIntent } from '$shared/utils/restart-intent';
import { SERVER_ENV } from '$backend/utils/env';
import { streamManager } from '$backend/chat/stream-manager';
import { countLiveSessions } from '$backend/terminal/ptykit';
import { tunnelKit } from '$backend/tunnel/tunnel-config';
import { debug } from '$shared/utils/logger';
import { fetchLatestManifest, type PackageManifest } from './registry';

export type RestartBlocker = 'unsupervised' | 'launcher-unknown' | 'launcher-changed' | 'bun-outdated';

export interface RestartReadiness {
	available: boolean;
	blocker?: RestartBlocker;
	/** The Bun range the new version needs, when `bun-outdated`. */
	requiredBun?: string;
	runningBun: string;
	/** Work a restart would stop — shown so nobody loses a reply mid-stream. */
	activeChats: number;
	activeTerminals: number;
	/**
	 * Public hostnames of the tunnels that are up. A restart stops them and
	 * nothing starts them again — a quick tunnel would come back on a new URL
	 * anyway — so a device reaching Clopen through one is cut off. The browser
	 * compares its own hostname: this is a decision only the tab can make.
	 */
	tunnelHosts: string[];
}

function tunnelHosts(): string[] {
	const hosts = new Set<string>();
	for (const tunnel of tunnelKit.list()) {
		try {
			if (tunnel.publicUrl) hosts.add(new URL(tunnel.publicUrl).hostname);
		} catch {
			// Not a URL yet (still starting).
		}
		for (const rule of tunnel.ingress ?? []) {
			if (rule.hostname) hosts.add(rule.hostname);
		}
	}
	return [...hosts];
}

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');

/** Read once: the launcher that started this process does not change under it. */
const runningLauncher = process.env[LAUNCHER_FINGERPRINT_ENV] || null;

function readInstalledManifest(): PackageManifest {
	return JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf-8')) as PackageManifest;
}

function installedLauncherFingerprint(): string | null {
	try {
		return computeLauncherFingerprint(PACKAGE_ROOT);
	} catch (error) {
		debug.error('server', 'Could not fingerprint the installed launcher:', error);
		return null;
	}
}

/**
 * Whether a restart would bring up `target`: what is installed on disk now
 * (after an update), or the latest published version (before one, so the
 * dialog can offer "Update & restart" in one go).
 */
export async function getRestartReadiness(target: 'installed' | 'latest'): Promise<RestartReadiness> {
	const base = {
		runningBun: Bun.version,
		activeChats: streamManager.getActiveStreams().length,
		activeTerminals: countLiveSessions(),
		tunnelHosts: tunnelHosts()
	};
	const blocked = (blocker: RestartBlocker, extra: Partial<RestartReadiness> = {}): RestartReadiness => ({
		...base, available: false, blocker, ...extra
	});

	const manifest = target === 'installed' ? readInstalledManifest() : await fetchLatestManifest();

	// First, because it holds however Clopen is restarted: by hand, the new
	// version would fail to start just the same, so `bun upgrade` is the step
	// the user must not miss.
	const requiredBun = manifest.engines?.bun;
	if (requiredBun && !Bun.semver.satisfies(Bun.version, requiredBun)) {
		return blocked('bun-outdated', { requiredBun });
	}

	if (!isSupervised()) return blocked('unsupervised');
	if (!runningLauncher) return blocked('launcher-unknown');

	const targetLauncher = target === 'installed'
		? installedLauncherFingerprint()
		: manifest.clopenLauncherFingerprint ?? null;
	if (!targetLauncher) return blocked('launcher-unknown');
	if (targetLauncher !== runningLauncher) return blocked('launcher-changed');

	return { ...base, available: true };
}

let installing = false;

/** Set by system:run-update around `bun add -g`; a restart in the middle would start a half-written install. */
export function setInstalling(value: boolean): void {
	installing = value;
}

export function isInstalling(): boolean {
	return installing;
}

let restartHandler: (() => void) | null = null;

/** Registered by backend/index.ts: shut down cleanly, exiting with RESTART_EXIT_CODE. */
export function onRestartRequested(handler: () => void): void {
	restartHandler = handler;
}

/**
 * Leave the port for the successor and go. Deferred a moment so the reply to
 * the request that asked for this still reaches the browser.
 */
export function requestRestart(): void {
	if (!restartHandler) throw new Error('Restart is not available in this process');
	writeRestartIntent(SERVER_ENV.DATA_DIR, SERVER_ENV.PORT, supervisorPid());
	setTimeout(restartHandler, 250);
}

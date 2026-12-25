/**
 * Restarting the server from the UI, so an update finishes without the user
 * going back to the terminal where they ran `clopen`.
 *
 * When and in what order — waiting for chats, installing, then this — is
 * decided by backend/update/run.ts; this module is the restart itself.
 *
 * It works because the server runs under `clopen`: the server exits with
 * RELOAD_EXIT_CODE, the launcher starts a fresh core from the files on disk —
 * the new version — and the core a fresh server (launcher-protocol.ts). Every
 * open tab waits on the update page (backend/update/page.ts) and returns once
 * the new server answers. Under a launcher from before there
 * was a core, the server exits with RESTART_EXIT_CODE and only it is replaced.
 * It is offered only when that is actually what will happen:
 *
 * - `unsupervised`: nothing would start the server again (`bun run dev`, a
 *   custom setup).
 * - `launcher-unknown`: the launcher did not say what it runs, so whether the
 *   update changed it cannot be told.
 * - `launcher-changed`: the update changes the launcher itself — the one
 *   process that is never read again (shared/utils/launcher-fingerprint.ts).
 *   Rare, since nearly everything lives below it. Run by Clopen's own systemd
 *   or launchd service, the launcher exits too (RELAUNCH_EXIT_CODE) and the
 *   service starts it again; anywhere else `clopen` has to be restarted by hand.
 * - `bun-outdated`: the new version needs a newer Bun than the one running;
 *   restarting would only crash-loop until the supervisor gives up.
 *
 * What comes back is an ordinary start: scripts/start.ts, then backend/index.ts,
 * which runs pending migrations and seeders before it opens the port — exactly
 * as when `clopen` is run by hand. A start held up by a long migration is not a
 * failure, so the tab never tells the user to stop Clopen; it keeps waiting.
 *
 * Tunnels survive it: the server lets go of them instead of stopping them, and
 * the next run adopts them (backend/index.ts), a quick tunnel with its URL — so
 * a device that reaches Clopen through one comes back like any other.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSupervised, launcherPid, restartOwner } from '$shared/utils/supervised-child';
import { RESTART_EXIT_CODE } from '$shared/utils/supervisor-protocol';
import { RELAUNCH_EXIT_CODE, RELOAD_EXIT_CODE } from '$shared/utils/launcher-protocol';
import { serviceRestartsLauncher } from '$backend/deploy/service';
import { LAUNCHER_FINGERPRINT_ENV, computeLauncherFingerprint } from '$shared/utils/launcher-fingerprint';
import { writeRestartIntent } from '$shared/utils/restart-intent';
import { SERVER_ENV } from '$backend/utils/env';
import { streamManager } from '$backend/chat/stream-manager';
import { sessionsWithQueuedMessages } from '$backend/ws/chat/composer';
import { countBusySessions } from '$backend/terminal/ptykit';
import { debug } from '$shared/utils/logger';
import { fetchLatestManifest, type PackageManifest } from './registry';

export type RestartBlocker = 'unsupervised' | 'launcher-unknown' | 'launcher-changed' | 'bun-outdated';

export interface RestartReadiness {
	available: boolean;
	blocker?: RestartBlocker;
	/** The Bun range the new version needs, when `bun-outdated`. */
	requiredBun?: string;
	runningBun: string;
	/**
	 * Chats replying, or with messages queued behind a reply. An update waits
	 * for these: cutting a turn off spoils the agent's work.
	 */
	activeChats: number;
	/**
	 * Terminals running a command. An update does not wait for these — a dev
	 * server never finishes by itself — it only says they will be stopped.
	 */
	activeTerminals: number;
}

/** What a restart is meant to bring up: what is on disk now, or a release about to be installed. */
export type RestartTarget = { kind: 'installed' } | { kind: 'release'; manifest: PackageManifest };

/** Chats an update has to wait for: replying, or holding queued messages (which a restart drops). */
export function countActiveChats(): number {
	const sessions = sessionsWithQueuedMessages();
	for (const stream of streamManager.getActiveStreams()) sessions.add(stream.chatSessionId);
	return sessions.size;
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
	const resolved: RestartTarget = target === 'installed' ? { kind: 'installed' } : { kind: 'release', manifest: await fetchLatestManifest() };
	return planRestart(resolved).readiness;
}

/**
 * The readiness, and when it is available, the exit code that brings up
 * `target`. For a release, judged on that release's own manifest — the one
 * the update then installs by its exact version, so a release published in
 * between cannot slip in unchecked.
 */
export function planRestart(target: RestartTarget): { readiness: RestartReadiness; exitCode: number } {
	const base = {
		runningBun: Bun.version,
		activeChats: countActiveChats(),
		activeTerminals: countBusySessions()
	};
	const blocked = (blocker: RestartBlocker, extra: Partial<RestartReadiness> = {}) => ({
		readiness: { ...base, available: false, blocker, ...extra },
		exitCode: 0
	});
	const available = (exitCode: number) => ({ readiness: { ...base, available: true }, exitCode });

	const manifest = target.kind === 'installed' ? readInstalledManifest() : target.manifest;

	// First, because it holds however Clopen is restarted: by hand, the new
	// version would fail to start just the same, so `bun upgrade` is the step
	// the user must not miss.
	const requiredBun = manifest.engines?.bun;
	if (requiredBun && !Bun.semver.satisfies(Bun.version, requiredBun)) {
		return blocked('bun-outdated', { requiredBun });
	}

	if (!isSupervised()) return blocked('unsupervised');
	if (!runningLauncher) return blocked('launcher-unknown');

	const targetLauncher = target.kind === 'installed'
		? installedLauncherFingerprint()
		: manifest.clopenLauncherFingerprint ?? null;
	if (!targetLauncher) return blocked('launcher-unknown');
	if (targetLauncher !== runningLauncher) {
		return serviceRestartsLauncher(launcherPid(), RELAUNCH_EXIT_CODE)
			? available(RELAUNCH_EXIT_CODE)
			: blocked('launcher-changed');
	}

	// Under a launcher from before the core, there is only a supervisor to restart the server.
	return available(launcherPid() ? RELOAD_EXIT_CODE : RESTART_EXIT_CODE);
}

let restartHandler: ((exitCode: number) => void) | null = null;

/** Registered by backend/index.ts: shut down cleanly, exiting with the code given. */
export function onRestartRequested(handler: (exitCode: number) => void): void {
	restartHandler = handler;
}

/**
 * Restart onto what is installed on disk: leave the port for the successor and
 * go. Deferred a moment so the reply to the request that asked for this still
 * reaches the browser. Throws, before anything happens, when it can't.
 */
export function requestRestart(): void {
	if (!restartHandler) throw new Error('Restart is not available in this process');
	const handler = restartHandler;
	const { readiness, exitCode } = planRestart({ kind: 'installed' });
	if (!readiness.available) throw new Error(`Restart is not available here (${readiness.blocker})`);
	// A relaunch comes back under a new launcher, which no intent can name;
	// it comes back on the port the service is configured with.
	if (exitCode !== RELAUNCH_EXIT_CODE) writeRestartIntent(SERVER_ENV.DATA_DIR, SERVER_ENV.PORT, restartOwner());
	setTimeout(() => handler(exitCode), 250);
}

/** Restart a supervised source checkout after a development-only data swap. */
export function requestDevelopmentRestart(): boolean {
	if (SERVER_ENV.NODE_ENV !== 'development' || !isSupervised() || !restartHandler) return false;
	const handler = restartHandler;
	setTimeout(() => handler(RESTART_EXIT_CODE), 250);
	return true;
}

/**
 * An update, from the moment it is asked for to the restart that applies it —
 * the one place that decides when Clopen's files change under it.
 *
 * Installing and restarting are one step. They used to be two: the update
 * installed, and the restart came whenever the user pressed it — minutes or
 * days later. In between, the server ran old code over new files, and
 * everything it loads on first use (engine adapters, rarely used routes) read
 * the new ones: "Cannot find module" in the model picker, until a restart.
 * Now nothing is written to disk until the server is about to restart onto it.
 *
 *   idle ─▶ waiting ─▶ countdown ─▶ updating ─▶ (restart; the new server is idle)
 *              │           │            │
 *              └───────────┴──▶ idle    └──▶ failed ─▶ idle
 *
 * - waiting: chats are replying, or have messages queued behind a reply. An
 *   agent cut off mid-turn spoils its work, so the update waits for them —
 *   including a turn waiting on the user's answer. Terminals are not waited
 *   for: a dev server never finishes by itself. Clopen stays usable, new chats
 *   included; "Update now" stops waiting.
 * - countdown: only for an automatic update with a tab open, so nobody is
 *   interrupted mid-sentence by a reload. "Not now" puts it off an hour.
 * - updating: new turns are refused, chat apps stop polling (their platforms
 *   hold messages until Clopen is back), and every tab moves to the update
 *   page (page.ts), which a refresh also lands on — it is served from memory,
 *   because the files are being replaced. Then `bun add -g` of the exact
 *   version that was checked, and the restart.
 * - failed: the install did not finish. Clopen keeps running the old version,
 *   new turns are accepted again and chat apps reopen.
 *
 * Everything is checked BEFORE anything is installed: a version the server
 * cannot restart onto by itself (the launcher changed outside a service, a
 * newer Bun needed, no supervisor) is installed only when a person asks, with
 * the steps to finish by hand — never by auto-update, which would leave old
 * code over new files indefinitely.
 *
 * The state lives here, on the server, so every tab and device shows the same
 * thing, and a tab opened halfway through picks it up.
 */

import { debug } from '$shared/utils/logger';
import { isNewerVersion } from '$shared/utils/semver';
import { setModuleSkewHint } from '$shared/utils/module-skew';
import { ws } from '$backend/utils/ws';
import { streamManager } from '$backend/chat/stream-manager';
import { startChatApps, stopChatApps } from '$backend/chat-apps';
import { readSystemSetting } from '$backend/settings/system-settings';
import { countActiveChats, planRestart, requestRestart } from './restart';
import { fetchLatestManifest, type PackageManifest } from './registry';
import { updateEnv, updateInstallBlocker } from './install-method';
import { installedOverRunning, readVersionFromDisk, RUNNING_VERSION } from './versions';

export type UpdateRunPhase = 'idle' | 'waiting' | 'countdown' | 'updating' | 'failed';
export type UpdateRunStep = 'installing' | 'restarting';

/** What every tab is shown. Durations are relative, so a device whose clock is off still counts right. */
export interface UpdateRunState {
	phase: UpdateRunPhase;
	/** `install`: install `toVersion`, then restart onto it. `restart`: it is on disk already. */
	kind: 'install' | 'restart' | null;
	/** Started by auto-update, not by a person. */
	auto: boolean;
	fromVersion: string;
	toVersion: string | null;
	/** Chats being waited for. */
	activeChats: number;
	/** Countdown left, as of when this was sent. */
	countdownMs: number | null;
	step: UpdateRunStep | null;
	/** How long the current step has run, as of when this was sent. */
	stepElapsedMs: number | null;
	/** How long installing took, once it is done. */
	installMs: number | null;
	/** Whether the server restarts by itself after installing; false means a restart by hand. */
	restartsAfter: boolean;
	error: string | null;
}

const COUNTDOWN_MS = 30_000;
const SNOOZE_MS = 60 * 60_000;
const WAIT_POLL_MS = 3_000;
const AUTO_FIRST_CHECK_MS = 60_000;
const AUTO_CHECK_INTERVAL_MS = 30 * 60_000;
const DRIFT_POLL_MS = 30_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const MAX_LOG_LINES = 400;
const PACKAGE_NAME = '@myrialabs/clopen';

let phase: UpdateRunPhase = 'idle';
let kind: 'install' | 'restart' | null = null;
let auto = false;
let manifest: PackageManifest | null = null;
let toVersion: string | null = null;
let restartsAfter = true;
let activeChats = 0;
let countdownEndsAt = 0;
let step: UpdateRunStep | null = null;
let stepStartedAt = 0;
let installMs: number | null = null;
let error: string | null = null;
let snoozedUntil = 0;
let log: string[] = [];

let waitTimer: ReturnType<typeof setInterval> | null = null;
let countdownTimer: ReturnType<typeof setTimeout> | null = null;
let snoozeTimer: ReturnType<typeof setTimeout> | null = null;

export function getUpdateRun(): UpdateRunState {
	const now = Date.now();
	return {
		phase,
		kind,
		auto,
		fromVersion: RUNNING_VERSION,
		toVersion,
		activeChats,
		countdownMs: phase === 'countdown' ? Math.max(0, countdownEndsAt - now) : null,
		step,
		stepElapsedMs: phase === 'updating' && stepStartedAt ? now - stepStartedAt : null,
		installMs,
		restartsAfter,
		error
	};
}

/** The install's output so far, for "Show details". */
export function getUpdateLog(): string[] {
	return log;
}

/** Whether the files are being replaced right now — the page is served instead of the app (backend/index.ts). */
export function isUpdating(): boolean {
	return phase === 'updating';
}

function broadcast(): void {
	ws.emit.global('system:update-run', getUpdateRun());
}

function autoUpdateEnabled(): boolean {
	return readSystemSetting((settings) => settings.autoUpdate, false);
}

function clearTimers(): void {
	if (waitTimer) clearInterval(waitTimer);
	if (countdownTimer) clearTimeout(countdownTimer);
	waitTimer = null;
	countdownTimer = null;
}

function reset(): void {
	clearTimers();
	phase = 'idle';
	kind = null;
	auto = false;
	manifest = null;
	toVersion = null;
	restartsAfter = true;
	activeChats = 0;
	step = null;
	stepStartedAt = 0;
	installMs = null;
	error = null;
}

/**
 * Start an update, or move one that is waiting along.
 *
 * - `install`: the latest release, by its exact version. When it is already on
 *   disk (installed by something else), this is a restart onto it.
 * - `restart`: onto what is on disk.
 * - `now`: skip waiting for chats and the countdown; running turns are
 *   stopped the way the Stop button stops them.
 *
 * Throws, before anything changes, when the update cannot happen here.
 */
export async function startUpdate(options: {
	kind: 'install' | 'restart';
	auto?: boolean;
	now?: boolean;
	release?: PackageManifest;
}): Promise<UpdateRunState> {
	if (phase === 'updating') throw new Error('Clopen is already updating');
	if (phase === 'waiting' || phase === 'countdown') {
		// A person pressing a button takes an automatic update over: no more
		// countdown, and Cancel no longer snoozes it.
		if (!options.auto) auto = false;
		proceed({ now: options.now === true, skipCountdown: !auto });
		return getUpdateRun();
	}

	let nextKind = options.kind;
	let release: PackageManifest | null = null;
	let willRestart = true;

	if (nextKind === 'install') {
		const blocker = updateInstallBlocker();
		if (blocker) throw new Error(blocker);
		release = options.release ?? (await fetchLatestManifest());
		if (installedOverRunning() === release.version) {
			nextKind = 'restart';
			release = null;
		} else {
			if (!isNewerVersion(RUNNING_VERSION, release.version)) throw new Error(`Clopen v${RUNNING_VERSION} is the latest`);
			const plan = planRestart({ kind: 'release', manifest: release });
			willRestart = plan.readiness.available;
			// Installed without a restart to follow, the new files would sit under
			// the old server until someone restarts it. A person can choose that
			// (the dialog then shows how to finish); auto-update must not.
			if (!willRestart && options.auto) {
				throw new Error(`v${release.version} can't be applied automatically here (${plan.readiness.blocker})`);
			}
		}
	}
	if (nextKind === 'restart') {
		const plan = planRestart({ kind: 'installed' });
		if (!plan.readiness.available) throw new Error(`Clopen can't restart itself here (${plan.readiness.blocker})`);
	}

	if (phase === 'failed') reset();
	kind = nextKind;
	auto = options.auto === true;
	manifest = release;
	toVersion = release?.version ?? installedOverRunning() ?? RUNNING_VERSION;
	restartsAfter = willRestart;
	error = null;
	debug.log('server', `Update to v${toVersion} requested (${kind}${auto ? ', automatic' : ''})`);
	proceed({ now: options.now === true, skipCountdown: !auto });
	return getUpdateRun();
}

/**
 * Take the next step: wait while chats are busy, count down when an automatic
 * update would interrupt someone looking at Clopen, else update.
 */
function proceed(options: { now: boolean; skipCountdown: boolean }): void {
	clearTimers();
	// Auto-update switched off while this one waited.
	if (auto && !autoUpdateEnabled()) {
		debug.log('server', 'Auto-update was turned off; the pending update is cancelled');
		reset();
		broadcast();
		return;
	}
	if (!options.now) {
		const chats = countActiveChats();
		if (chats > 0) {
			phase = 'waiting';
			activeChats = chats;
			waitTimer = setInterval(checkWaiting, WAIT_POLL_MS);
			waitTimer.unref?.();
			broadcast();
			return;
		}
		if (!options.skipCountdown && ws.connectedClientCount() > 0) {
			phase = 'countdown';
			activeChats = 0;
			countdownEndsAt = Date.now() + COUNTDOWN_MS;
			// Chats started during the countdown are waited for again.
			countdownTimer = setTimeout(() => proceed({ now: false, skipCountdown: true }), COUNTDOWN_MS);
			broadcast();
			return;
		}
	}
	void execute();
}

function checkWaiting(): void {
	if (phase !== 'waiting') return;
	const chats = countActiveChats();
	if (chats === 0) {
		proceed({ now: false, skipCountdown: !auto });
		return;
	}
	if (chats !== activeChats) {
		activeChats = chats;
		broadcast();
	}
}

// A turn ending is the moment a wait can end; the poll covers the queue,
// whose next message starts a beat after the turn before it ends.
streamManager.on('stream:lifecycle', () => {
	if (phase === 'waiting') setTimeout(checkWaiting, 500);
});

/** Stop waiting or counting down. Automatic updates are then left alone for an hour. */
export function cancelUpdate(): UpdateRunState {
	if (phase !== 'waiting' && phase !== 'countdown') return getUpdateRun();
	if (auto) {
		snoozedUntil = Date.now() + SNOOZE_MS;
		if (snoozeTimer) clearTimeout(snoozeTimer);
		snoozeTimer = setTimeout(() => void autoCheck(), SNOOZE_MS);
		snoozeTimer.unref?.();
		debug.log('server', 'Automatic update put off for an hour');
	}
	reset();
	broadcast();
	return getUpdateRun();
}

/** Close a failed update's report. */
export function dismissUpdateFailure(): UpdateRunState {
	if (phase === 'failed') {
		reset();
		broadcast();
	}
	return getUpdateRun();
}

function appendLog(text: string): void {
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		log.push(line);
	}
	if (log.length > MAX_LOG_LINES) log = log.slice(-MAX_LOG_LINES);
}

async function execute(): Promise<void> {
	clearTimers();
	phase = 'updating';
	activeChats = 0;
	step = kind === 'install' ? 'installing' : 'restarting';
	stepStartedAt = Date.now();
	installMs = null;
	error = null;
	log = [];
	const version = toVersion ?? RUNNING_VERSION;
	streamManager.refuseNewStreams(`Clopen is updating to v${version}. Send it again in a minute.`);
	// Every tab moves to the update page now, before anything changes on disk.
	broadcast();
	// Bounded: a bot mid-request must not hold the update.
	await Promise.race([
		stopChatApps().catch((err) => debug.warn('server', 'Could not pause chat apps for the update:', err)),
		Bun.sleep(5_000)
	]);

	try {
		if (kind === 'install' && manifest) {
			await install(manifest.version);
			installMs = Date.now() - stepStartedAt;
			const installed = readVersionFromDisk();
			if (installed !== manifest.version) {
				throw new Error(`The install finished, but v${installed} is on disk instead of v${manifest.version}`);
			}
			if (!restartsAfter) {
				// Asked for by a person, knowing it needs a restart by hand: the
				// dialog shows how, from the version on disk.
				appendLog(`Installed v${installed}. Restart Clopen to start using it.`);
				announcedDrift = installed;
				resume();
				reset();
				broadcast();
				ws.emit.global('system:update-completed', { fromVersion: RUNNING_VERSION, toVersion: installed });
				return;
			}
		}
		step = 'restarting';
		stepStartedAt = Date.now();
		broadcast();
		requestRestart();
		ws.emit.global('system:restarting', { toVersion: version });
	} catch (err) {
		error = err instanceof Error ? err.message : String(err);
		appendLog(error);
		debug.error('server', 'Update failed:', err);
		phase = 'failed';
		step = null;
		resume();
		broadcast();
	}
}

/** Back to normal after an update that did not restart. */
function resume(): void {
	streamManager.acceptNewStreams();
	void startChatApps();
}

/** `bun add -g` this exact version, into the folder this Clopen runs from. */
async function install(version: string): Promise<void> {
	debug.log('server', `Installing ${PACKAGE_NAME}@${version}...`);
	appendLog(`$ bun add -g ${PACKAGE_NAME}@${version}`);
	const proc = Bun.spawn(['bun', 'add', '-g', `${PACKAGE_NAME}@${version}`], {
		stdout: 'pipe',
		stderr: 'pipe',
		env: updateEnv()
	});
	// A registry that stops answering would otherwise hold the update — and
	// every tab on the update page — forever.
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill();
	}, INSTALL_TIMEOUT_MS);
	await Promise.all([pipeToLog(proc.stdout), pipeToLog(proc.stderr)]);
	const exitCode = await proc.exited;
	clearTimeout(timer);
	if (timedOut) throw new Error(`The install timed out after ${INSTALL_TIMEOUT_MS / 60_000} minutes`);
	if (exitCode !== 0) throw new Error(`The install failed (bun exited with code ${exitCode})`);
}

async function pipeToLog(stream: ReadableStream<Uint8Array>): Promise<void> {
	const decoder = new TextDecoder();
	const reader = stream.getReader();
	let pending = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		pending += decoder.decode(value, { stream: true });
		const end = pending.lastIndexOf('\n');
		if (end >= 0) {
			appendLog(pending.slice(0, end));
			pending = pending.slice(end + 1);
		}
	}
	appendLog(pending + decoder.decode());
}

// ── Something else installed a new version ─────────────────────────────────

let announcedDrift: string | null = null;

/**
 * Notice a version installed over this server by something other than an
 * update from here (`bun add -g`, `clopen update` on Windows): every tab is
 * told a restart is needed, and with auto-update on, the restart is planned
 * like any other — after the chats, with a countdown.
 */
function checkDrift(): void {
	if (phase === 'updating') return;
	const disk = installedOverRunning();
	if (!disk || disk === announcedDrift) return;
	announcedDrift = disk;
	debug.log('server', `v${disk} was installed over the running v${RUNNING_VERSION}`);
	ws.emit.global('system:update-completed', { fromVersion: RUNNING_VERSION, toVersion: disk });
	if (phase === 'idle' && autoUpdateEnabled() && Date.now() >= snoozedUntil) {
		startUpdate({ kind: 'restart', auto: true }).catch((err) => {
			debug.log('server', 'Restart onto the installed version is left to the user:', err instanceof Error ? err.message : err);
		});
	}
}

// ── Auto-update ─────────────────────────────────────────────────────────────

async function autoCheck(): Promise<void> {
	checkDrift();
	if (phase !== 'idle' || Date.now() < snoozedUntil || !autoUpdateEnabled()) return;
	// A container image, a checkout, the desktop app, a read-only install:
	// updates come from elsewhere, and the check only informs.
	if (updateInstallBlocker()) return;
	if (installedOverRunning()) return; // checkDrift() has planned the restart
	try {
		const release = await fetchLatestManifest();
		if (!isNewerVersion(RUNNING_VERSION, release.version)) return;
		await startUpdate({ kind: 'install', auto: true, release });
	} catch (err) {
		debug.log('server', 'Automatic update skipped:', err instanceof Error ? err.message : err);
	}
}

let started = false;

/**
 * Start watching for updates: auto-update when it is on, and a version
 * installed over this server by anything else. Runs on the server, so it
 * works with no tab open — a VPS, a phone that only talks over Telegram.
 */
export function startUpdateWatch(): void {
	if (started) return;
	started = true;
	setModuleSkewHint(() => {
		const disk = installedOverRunning();
		if (!disk) return null;
		queueMicrotask(checkDrift);
		return `Clopen v${disk} was installed while v${RUNNING_VERSION} kept running. Restart Clopen to finish the update.`;
	});
	const first = setTimeout(() => void autoCheck(), AUTO_FIRST_CHECK_MS);
	first.unref?.();
	const interval = setInterval(() => void autoCheck(), AUTO_CHECK_INTERVAL_MS);
	interval.unref?.();
	const drift = setInterval(checkDrift, DRIFT_POLL_MS);
	drift.unref?.();
}

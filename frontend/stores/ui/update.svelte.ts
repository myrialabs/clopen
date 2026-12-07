/**
 * Update Status Store
 *
 * What Clopen knows about updates, for the banner, the What's new dialog and
 * Settings → Updates. An update itself runs on the server
 * (backend/update/run.ts) — waiting for replying chats, installing, restarting
 * — and every tab mirrors that run (`run`), so all of them show the same thing.
 * When it starts replacing files, every tab moves to the update page, which
 * brings it back once the new version answers.
 */

import ws, { onWsReconnect } from '$frontend/utils/ws';
import { systemSettings, updateSystemSettings } from '$frontend/stores/features/settings.svelte';
import { debug } from '$shared/utils/logger';
import { compareVersions } from '$shared/utils/semver';
import type { ReleaseNote } from '$shared/types/release-notes';
import type { UpdateRunState } from '$backend/update/run';

export type UpdateRun = UpdateRunState;

export interface RestartReadiness {
	available: boolean;
	blocker?: 'unsupervised' | 'launcher-unknown' | 'launcher-changed' | 'bun-outdated';
	requiredBun?: string;
	runningBun: string;
	/** Chats replying or with queued messages — an update waits for them. */
	activeChats: number;
	/** Terminals running a command — an update stops them. */
	activeTerminals: number;
}

const IDLE_RUN: UpdateRun = {
	phase: 'idle',
	kind: null,
	auto: false,
	fromVersion: '',
	toVersion: null,
	activeChats: 0,
	countdownMs: null,
	step: null,
	stepElapsedMs: null,
	installMs: null,
	restartsAfter: true,
	error: null
};

interface UpdateState {
	currentVersion: string;
	latestVersion: string;
	updateAvailable: boolean;
	checking: boolean;
	/** When the last check finished successfully (ms epoch). */
	lastCheckedAt: number | null;
	dismissed: boolean;
	/** The last check or update request that failed, and which it was. */
	error: string | null;
	errorType: 'check' | 'update' | null;
	/** A version is installed over the running one and waits for a restart. */
	pendingRestart: boolean;
	pendingVersions: { from: string; to: string } | null;
	releaseNotes: ReleaseNote[] | null;
	releaseNotesLoading: boolean;
	releaseNotesError: string | null;
	/**
	 * The What's new dialog. One dialog for both moments: before an update it
	 * previews what is coming, after one it says what landed and how to finish.
	 */
	showWhatsNewModal: boolean;
	/**
	 * Whether the server can restart itself onto the version that matters right
	 * now: the installed one when a restart is pending, the latest one before an
	 * update. Null until asked (see refreshRestartReadiness).
	 */
	restartReadiness: RestartReadiness | null;
	/**
	 * Whether the server has been asked at least once since a restart became
	 * pending. Until then the dialog says it is checking, rather than flash
	 * the manual Ctrl+C steps for the second it takes to find out.
	 */
	restartReadinessChecked: boolean;
	/** Why an update can't be installed from here (source checkout, read-only install, the desktop app). */
	installBlocker: string | null;
	/** Runs in a container: a newer Bun comes from a newer image. */
	container: boolean;
	/** The update in progress on the server (backend/update/run.ts). */
	run: UpdateRun;
	/** When the run's countdown ends, on this device's clock. */
	countdownEndsAt: number | null;
	/** A start/cancel request is on its way. */
	requesting: boolean;
}

export const updateState = $state<UpdateState>({
	currentVersion: '',
	latestVersion: '',
	updateAvailable: false,
	checking: false,
	lastCheckedAt: null,
	dismissed: false,
	error: null,
	errorType: null,
	pendingRestart: false,
	pendingVersions: null,
	releaseNotes: null,
	releaseNotesLoading: false,
	releaseNotesError: null,
	showWhatsNewModal: false,
	restartReadiness: null,
	restartReadinessChecked: false,
	installBlocker: null,
	container: false,
	run: IDLE_RUN,
	countdownEndsAt: null,
	requesting: false
});

let checkInterval: ReturnType<typeof setInterval> | null = null;
let leaving = false;

/**
 * Follow the server's run. Durations arrive relative ("ends in 23s"), so the
 * countdown is pinned to this device's clock here, whatever that clock says.
 */
function applyRun(run: UpdateRun): void {
	const before = updateState.run;
	updateState.run = run;
	updateState.countdownEndsAt = run.phase === 'countdown' && run.countdownMs !== null ? Date.now() + run.countdownMs : null;
	if (run.phase === 'updating') {
		goToUpdatePage();
		return;
	}
	// Something to see or answer: an update about to start, or one that failed.
	if ((run.phase === 'countdown' || run.phase === 'failed') && run.phase !== before.phase) {
		updateState.dismissed = false;
	}
	// Waiting ended without updating (cancelled, or put off): what it showed is stale.
	if (run.phase === 'idle' && before.phase !== 'idle') void refreshRestartReadiness();
}

/**
 * The files are being replaced: leave for the update page, which is served
 * from the server's memory and comes back here once the new version answers.
 */
function goToUpdatePage(): void {
	if (leaving) return;
	leaving = true;
	const back = window.location.pathname + window.location.search + window.location.hash;
	window.location.replace(`/api/update/page?return=${encodeURIComponent(back)}`);
}

/** Check for updates from npm registry */
export async function checkForUpdate(): Promise<void> {
	if (updateState.checking) return;

	updateState.checking = true;
	if (updateState.errorType === 'check') {
		updateState.error = null;
		updateState.errorType = null;
	}

	try {
		const result = await ws.http('system:check-update', {});
		updateState.currentVersion = result.currentVersion;
		updateState.latestVersion = result.latestVersion;
		updateState.updateAvailable = result.updateAvailable;
		updateState.lastCheckedAt = Date.now();
		updateState.installBlocker = result.installBlocker ?? null;
		updateState.container = result.container;
		applyRun(result.run);

		// A version installed over this one waits for a restart. The dialog
		// opens the first time this tab learns of it, not on every periodic
		// check after — the banner keeps it reachable.
		if (result.pendingRestart && result.pendingUpdate) {
			const firstSeen = !updateState.pendingRestart;
			updateState.pendingRestart = true;
			updateState.pendingVersions = { from: result.pendingUpdate.fromVersion, to: result.pendingUpdate.toVersion };
			updateState.latestVersion = result.pendingUpdate.toVersion;
			if (firstSeen && result.run.phase === 'idle') updateState.showWhatsNewModal = true;
			fetchReleaseNotes();
		}
		void refreshRestartReadiness();

		// Manual-update users get a "what's new" preview before they decide to
		// update. With auto-update on, the server installs it on its own (after
		// any replying chats, with a countdown) and the preview would only race it.
		const autoInstalls = systemSettings.autoUpdate && !result.installBlocker;
		if (
			result.updateAvailable &&
			!result.pendingRestart &&
			!autoInstalls &&
			result.run.phase === 'idle' &&
			systemSettings.lastSeenReleaseNotesVersion !== result.latestVersion
		) {
			await fetchReleaseNotes();
			updateState.showWhatsNewModal = true;
		}
	} catch (err) {
		updateState.error = err instanceof Error ? err.message : 'Failed to check for updates';
		updateState.errorType = 'check';
		debug.error('server', 'Update check failed:', err);
	} finally {
		updateState.checking = false;
	}
}

async function request(action: () => Promise<UpdateRun>): Promise<void> {
	if (updateState.requesting) return;
	updateState.requesting = true;
	if (updateState.errorType === 'update') {
		updateState.error = null;
		updateState.errorType = null;
	}
	try {
		applyRun(await action());
	} catch (err) {
		updateState.error = err instanceof Error ? err.message : 'The update could not start';
		updateState.errorType = 'update';
		debug.error('server', 'Update request failed:', err);
		await refreshRestartReadiness();
	} finally {
		updateState.requesting = false;
	}
}

/**
 * Update Clopen: install the latest version and restart onto it, or restart
 * onto one already installed. The server waits for replying chats first;
 * `now` skips that wait and stops them the way the Stop button does.
 */
export function startUpdate(options: { now?: boolean } = {}): Promise<void> {
	const kind = updateState.run.kind ?? (updateState.pendingRestart ? 'restart' : 'install');
	return request(() => ws.http('system:update-start', { kind, now: options.now }));
}

/** Stop waiting or counting down. An automatic update is then left alone for an hour. */
export function cancelUpdate(): Promise<void> {
	return request(() => ws.http('system:update-cancel', {}));
}

/** Close the report of an update that did not finish. */
export function dismissUpdateFailure(): Promise<void> {
	return request(() => ws.http('system:update-dismiss', {}));
}

/**
 * Whether the loaded releases already reach `version`. A list fetched before
 * a newer release came out does not, so asking again is how the dialog for
 * that newer release gets its notes instead of showing the old list.
 */
function hasNotesFor(version: string): boolean {
	const releases = updateState.releaseNotes;
	if (!releases) return false;
	return !version || releases.some(release => compareVersions(release.version, version) >= 0);
}

/** Fetch Clopen's recent releases from GitHub, parsed into grouped changes */
export async function fetchReleaseNotes(): Promise<void> {
	if (updateState.releaseNotesLoading || hasNotesFor(updateState.latestVersion)) return;
	updateState.releaseNotesLoading = true;
	updateState.releaseNotesError = null;
	try {
		const data = await ws.http('system:get-release-notes', {});
		updateState.releaseNotes = data;
	} catch (err) {
		updateState.releaseNotesError = err instanceof Error ? err.message : 'Failed to load release notes';
		debug.error('server', 'Failed to fetch release notes:', err);
	} finally {
		updateState.releaseNotesLoading = false;
	}
}

/** Fetch release notes again regardless of what is loaded (the retry button) */
export async function refetchReleaseNotes(): Promise<void> {
	updateState.releaseNotes = null;
	await fetchReleaseNotes();
}

/** Open the What's new dialog on demand (banner, Settings → Updates). */
export function openWhatsNew(): void {
	updateState.showWhatsNewModal = true;
	fetchReleaseNotes();
	void refreshRestartReadiness();
}

/**
 * Ask the server whether it can restart itself: onto the installed version
 * when a restart is pending, onto the latest one while an update is only on
 * offer. Also refreshes the chats an update would wait for and the terminals
 * it would stop.
 */
export async function refreshRestartReadiness(): Promise<void> {
	const target = updateState.pendingRestart ? 'installed' : updateState.updateAvailable ? 'latest' : null;
	if (!target) {
		updateState.restartReadiness = null;
		return;
	}
	try {
		updateState.restartReadiness = await ws.http('system:restart-readiness', { target });
	} catch (err) {
		// Unknown is treated as "not available": the manual steps always work.
		updateState.restartReadiness = null;
		debug.error('server', 'Restart readiness check failed:', err);
	} finally {
		if (target === 'installed') updateState.restartReadinessChecked = true;
	}
}

/**
 * Whether the server can restart itself. Every device comes back afterwards,
 * including one that reaches Clopen through a tunnel: tunnels outlive the
 * restart (backend/update/restart.ts).
 */
export function canRestartHere(readiness: RestartReadiness | null): boolean {
	return !!readiness?.available;
}

/** "2 chats are replying" — what an update waits for. Empty when nothing. */
export function chatsSummary(count: number): string {
	if (!count) return '';
	return count === 1 ? '1 chat is still working' : `${count} chats are still working`;
}

/** "1 terminal is running a command" — what an update stops. Empty when nothing. */
export function terminalsSummary(count: number): string {
	if (!count) return '';
	return count === 1 ? '1 terminal is running a command' : `${count} terminals are running commands`;
}

/** Whether an update is waiting, counting down or replacing files right now. */
export function updateInProgress(run: UpdateRun): boolean {
	return run.phase === 'waiting' || run.phase === 'countdown' || run.phase === 'updating';
}

/**
 * Close the What's new dialog. For an available update, remember the version so
 * the preview does not pop up again for it; after an update, the dialog stays
 * reachable from the banner until the restart.
 */
export function dismissWhatsNew(): void {
	updateState.showWhatsNewModal = false;
	if (updateState.updateAvailable && !updateState.pendingRestart) {
		updateSystemSettings({ lastSeenReleaseNotesVersion: updateState.latestVersion });
	}
}

/** Releases after `from`, up to and including `to`, newest first. */
export function releasesBetween(releases: ReleaseNote[], from: string, to: string): ReleaseNote[] {
	return releases.filter(release => compareVersions(release.version, from) > 0 && compareVersions(release.version, to) <= 0);
}


/** Dismiss the update banner (not while a restart is pending or an update is under way) */
export function dismissUpdate(): void {
	if (updateState.pendingRestart || updateInProgress(updateState.run)) return;
	updateState.dismissed = true;
}

// A version was installed over the running server (an update that needs a
// restart by hand, or `bun add -g` from outside): a restart is pending.
ws.on('system:update-completed', (payload) => {
	debug.log('server', 'Update completed broadcast received');
	updateState.updateAvailable = false;
	updateState.pendingRestart = true;
	updateState.pendingVersions = { from: payload.fromVersion, to: payload.toVersion };
	updateState.latestVersion = payload.toVersion;
	updateState.showWhatsNewModal = true;
	updateState.dismissed = false;
	updateState.error = null;
	updateState.errorType = null;
	updateState.restartReadinessChecked = false;
	fetchReleaseNotes();
	void refreshRestartReadiness();
});

// The update in progress changed — on this tab's request or anyone else's.
ws.on('system:update-run', (run) => {
	applyRun(run);
});

// A restart that did not come through a run this tab followed: wait for it
// on the update page rather than report a lost connection.
ws.on('system:restarting', () => {
	goToUpdatePage();
});

// After a WS reconnect (e.g. the server process was restarted to apply an update),
// verify the server is still running the version this tab last observed. A mismatch
// means the reconnect happened against new code — the loaded JS/CSS bundle is stale,
// so reload instead of leaving the user on an old frontend talking to a new backend.
// Version numbers only change on a real update (not on `bun --watch` dev restarts),
// so this won't fire on every backend hot-reload during development.
onWsReconnect(() => {
	if (!updateState.currentVersion) return;
	ws.http('system:check-update', {})
		.then(result => {
			if (result.currentVersion !== updateState.currentVersion) {
				debug.log('server', `Server version changed after reconnect (${updateState.currentVersion} -> ${result.currentVersion}), reloading`);
				window.location.reload();
				return;
			}
			applyRun(result.run);
		})
		.catch(err => {
			debug.error('server', 'Version check after reconnect failed:', err);
		});
});

// A part of the app loaded on first use failed to load: usually its file was
// replaced by a version installed under the running server. The check finds
// that out and shows the restart banner, wherever the failure happened.
window.addEventListener('vite:preloadError', () => {
	void checkForUpdate();
});

/** Start periodic update checks (every 30 minutes) */
export function startUpdateChecker(): void {
	// Initial check after 5 seconds (let the app settle)
	setTimeout(() => {
		checkForUpdate();
	}, 5000);

	// Periodic check every 30 minutes
	if (checkInterval) clearInterval(checkInterval);
	checkInterval = setInterval(() => {
		updateState.dismissed = false; // Reset dismissal on new checks
		checkForUpdate();
	}, 30 * 60 * 1000);
}

/** Stop periodic update checks */
export function stopUpdateChecker(): void {
	if (checkInterval) {
		clearInterval(checkInterval);
		checkInterval = null;
	}
}

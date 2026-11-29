/**
 * Update Status Store
 * Tracks npm package update availability and auto-update state
 */

import ws, { onWsReconnect } from '$frontend/utils/ws';
import { systemSettings, updateSystemSettings } from '$frontend/stores/features/settings.svelte';
import { debug } from '$shared/utils/logger';
import { compareVersions } from '$shared/utils/semver';
import type { ReleaseNote } from '$shared/types/release-notes';

export interface RestartReadiness {
	available: boolean;
	blocker?: 'unsupervised' | 'launcher-unknown' | 'launcher-changed' | 'bun-outdated';
	requiredBun?: string;
	runningBun: string;
	activeChats: number;
	activeTerminals: number;
	tunnelHosts: string[];
}

/**
 * How long the install request may take. `bun add -g` of the whole package
 * routinely passes the 30s default, which used to report "Update failed"
 * while the install carried on. A little over the server's own 10-minute cap,
 * so the server's answer — success or its timeout — is what the tab shows.
 */
const INSTALL_REQUEST_TIMEOUT_MS = 11 * 60_000;

/** How long a restart may take before the tab says it is taking longer than usual. */
const RESTART_TIMEOUT_MS = 45_000;

interface UpdateState {
	currentVersion: string;
	latestVersion: string;
	updateAvailable: boolean;
	checking: boolean;
	/** When the last check finished successfully (ms epoch). */
	lastCheckedAt: number | null;
	updating: boolean;
	dismissed: boolean;
	error: string | null;
	errorType: 'check' | 'update' | null;
	updateOutput: string | null;
	updateSuccess: boolean;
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
	 * now: the installed one after an update, the latest one before. Null until
	 * asked (see refreshRestartReadiness).
	 */
	restartReadiness: RestartReadiness | null;
	/**
	 * Whether the server has been asked at least once since the update was
	 * installed. Until then the dialog says it is checking, rather than flash
	 * the manual Ctrl+C steps for the second it takes to find out.
	 */
	restartReadinessChecked: boolean;
	/**
	 * `restarting` from the request until this tab reloads; `timed-out` if it
	 * has not come back in time; `cut-off` when this device reaches Clopen
	 * through a tunnel, which the restart stops — it cannot come back here.
	 */
	restartPhase: 'idle' | 'restarting' | 'timed-out' | 'cut-off';
	restartError: string | null;
	/** Why an update can't be installed from here (source checkout, read-only install, the desktop app). */
	installBlocker: string | null;
	/** Runs in a container: a newer Bun comes from a newer image. */
	container: boolean;
}

export const updateState = $state<UpdateState>({
	currentVersion: '',
	latestVersion: '',
	updateAvailable: false,
	checking: false,
	lastCheckedAt: null,
	updating: false,
	dismissed: false,
	error: null,
	errorType: null,
	updateOutput: null,
	updateSuccess: false,
	pendingRestart: false,
	pendingVersions: null,
	releaseNotes: null,
	releaseNotesLoading: false,
	releaseNotesError: null,
	showWhatsNewModal: false,
	restartReadiness: null,
	restartReadinessChecked: false,
	restartPhase: 'idle',
	restartError: null,
	installBlocker: null,
	container: false
});

let restartTimer: ReturnType<typeof setTimeout> | null = null;

let checkInterval: ReturnType<typeof setInterval> | null = null;

/** Check for updates from npm registry */
export async function checkForUpdate(): Promise<void> {
	if (updateState.checking || updateState.updating) return;

	updateState.checking = true;
	updateState.error = null;
	updateState.errorType = null;

	try {
		const result = await ws.http('system:check-update', {});
		updateState.currentVersion = result.currentVersion;
		updateState.latestVersion = result.latestVersion;
		updateState.updateAvailable = result.updateAvailable;
		updateState.lastCheckedAt = Date.now();
		updateState.installBlocker = result.installBlocker ?? null;
		updateState.container = result.container;

		// Restore pending restart state from backend (survives page refresh).
		// The dialog opens the first time this tab learns of it, not on every
		// periodic check after — the banner keeps it reachable.
		if (result.pendingRestart && result.pendingUpdate) {
			const firstSeen = !updateState.pendingRestart;
			updateState.pendingRestart = true;
			updateState.pendingVersions = { from: result.pendingUpdate.fromVersion, to: result.pendingUpdate.toVersion };
			updateState.updateSuccess = true;
			updateState.latestVersion = result.pendingUpdate.toVersion;
			if (firstSeen) updateState.showWhatsNewModal = true;
			fetchReleaseNotes();
		}
		void refreshRestartReadiness();

		// Auto-update if enabled and update is available (skip if already pending restart)
		if (result.updateAvailable && systemSettings.autoUpdate && !result.pendingRestart && !result.installBlocker) {
			debug.log('server', 'Auto-update enabled, starting update...');
			await runUpdate();
		} else if (
			result.updateAvailable &&
			!result.pendingRestart &&
			systemSettings.lastSeenReleaseNotesVersion !== result.latestVersion
		) {
			// Manual-update users get a "what's new" preview before they decide to update.
			// Auto-update users skip this (the update is about to happen anyway) and instead
			// see the changelog folded into the post-update restart dialog.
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

/** Run the package update */
export async function runUpdate(): Promise<void> {
	if (updateState.updating) return;

	updateState.updating = true;
	updateState.error = null;
	updateState.errorType = null;
	updateState.updateOutput = null;

	try {
		const result = await ws.http('system:run-update', {}, INSTALL_REQUEST_TIMEOUT_MS);
		updateState.updateOutput = result.output;
		updateState.updateSuccess = true;
		updateState.updateAvailable = false;
		updateState.pendingRestart = true;
		updateState.pendingVersions = { from: updateState.currentVersion, to: result.newVersion };
		updateState.latestVersion = result.newVersion;
		updateState.showWhatsNewModal = true;
		fetchReleaseNotes();
		await refreshRestartReadiness();

		debug.log('server', 'Update completed successfully');
	} catch (err) {
		updateState.error = err instanceof Error ? err.message : 'Update failed';
		updateState.errorType = 'update';
		debug.error('server', 'Update failed:', err);
	} finally {
		updateState.updating = false;
	}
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
 * once an update is in, onto the latest one while an update is only on offer
 * (that is what turns "Update now" into "Update & restart"). Also refreshes
 * the count of chats and terminals a restart would stop.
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
 * Whether this tab reaches Clopen through a tunnel. Tunnels stop on a restart
 * and are not started again, so restarting from here would cut this device off
 * with no way back — the restart has to come from the machine running Clopen.
 */
export function connectedThroughTunnel(readiness: RestartReadiness | null): boolean {
	return !!readiness?.tunnelHosts.includes(window.location.hostname);
}

/** Whether the server can restart itself and this device would come back afterwards. */
export function canRestartHere(readiness: RestartReadiness | null): boolean {
	return !!readiness?.available && !connectedThroughTunnel(readiness);
}

/** What a restart would stop, for the confirmation line. Empty when nothing would. */
export function activeWorkSummary(readiness: RestartReadiness | null): string {
	if (!readiness) return '';
	const tunnels = readiness.tunnelHosts.length;
	const parts = [
		readiness.activeChats ? `${readiness.activeChats} ${readiness.activeChats === 1 ? 'chat is' : 'chats are'} still replying` : '',
		readiness.activeTerminals ? `${readiness.activeTerminals} ${readiness.activeTerminals === 1 ? 'terminal is' : 'terminals are'} open` : '',
		tunnels ? `${tunnels} ${tunnels === 1 ? 'tunnel is' : 'tunnels are'} up` : ''
	].filter(Boolean);
	if (!parts.length) return '';
	const last = parts.pop()!;
	return parts.length ? `${parts.join(', ')} and ${last}` : last;
}

/**
 * Restart the server onto the installed version. This tab then waits: the
 * reconnect handler below reloads it once the server is back. If it is not
 * back in time, the dialog falls back to the manual steps.
 */
export async function restartServer(): Promise<void> {
	if (updateState.restartPhase === 'restarting') return;
	updateState.restartError = null;
	try {
		await ws.http('system:restart', {});
		markRestarting();
	} catch (err) {
		updateState.restartError = err instanceof Error ? err.message : 'Restart failed';
		debug.error('server', 'Restart request failed:', err);
		await refreshRestartReadiness();
	}
}

function markRestarting(): void {
	updateState.restartPhase = 'restarting';
	// The reply to the request can be lost to the shutdown it caused; the
	// broadcast is what says the restart is really happening.
	updateState.restartError = null;
	if (restartTimer) clearTimeout(restartTimer);
	restartTimer = setTimeout(() => {
		if (updateState.restartPhase === 'restarting') updateState.restartPhase = 'timed-out';
	}, RESTART_TIMEOUT_MS);
}

/**
 * Restart from a button, after asking the server again: the counts on screen
 * can be minutes old, and a chat started since then would be cut off without
 * the warning the user agreed to. Restarts only if nothing more would stop
 * than what `accepted` (the readiness the user was shown) listed; otherwise
 * returns false, and the refreshed warning is what the user sees next.
 */
export async function restartIfStillSafe(accepted: RestartReadiness | null): Promise<boolean> {
	await refreshRestartReadiness();
	const now = updateState.restartReadiness;
	if (!now || !canRestartHere(now)) return false;
	const noMoreThanAccepted =
		now.activeChats <= (accepted?.activeChats ?? 0) &&
		now.activeTerminals <= (accepted?.activeTerminals ?? 0) &&
		now.tunnelHosts.length <= (accepted?.tunnelHosts.length ?? 0);
	if (!noMoreThanAccepted) return false;
	await restartServer();
	return true;
}

/**
 * Install the update, then restart onto it in one go — unless a restart would
 * cut off a reply or a terminal, in which case the dialog stops at "installed"
 * and lets the user pick the moment.
 */
export async function updateAndRestart(): Promise<void> {
	await runUpdate();
	const readiness = updateState.restartReadiness;
	if (!updateState.pendingRestart || !readiness || !canRestartHere(readiness)) return;
	if (activeWorkSummary(readiness)) return;
	await restartServer();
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

/** Dismiss the update banner (not allowed when restart is pending) */
export function dismissUpdate(): void {
	if (updateState.pendingRestart) return;
	updateState.dismissed = true;
}

// Listen for update-completed broadcast (notifies other tabs/clients)
ws.on('system:update-completed', (payload) => {
	debug.log('server', 'Update completed broadcast received');
	updateState.updateSuccess = true;
	updateState.updateAvailable = false;
	updateState.pendingRestart = true;
	updateState.pendingVersions = { from: payload.fromVersion, to: payload.toVersion };
	updateState.latestVersion = payload.toVersion;
	updateState.showWhatsNewModal = true;
	updateState.dismissed = false;
	// A tab whose own Update was refused because another tab's install was
	// running would otherwise keep that error after the install succeeded.
	updateState.error = null;
	updateState.errorType = null;
	fetchReleaseNotes();
	void refreshRestartReadiness();
});

// Another tab (or this one) asked the server to restart: wait for it instead
// of treating the dropped connection as an outage.
ws.on('system:restarting', ({ tunnelHosts }) => {
	if (tunnelHosts.includes(window.location.hostname)) {
		updateState.restartPhase = 'cut-off';
		return;
	}
	markRestarting();
});

// After a WS reconnect (e.g. the server process was restarted to apply an update),
// verify the server is still running the version this tab last observed. A mismatch
// means the reconnect happened against new code — the loaded JS/CSS bundle is stale,
// so reload instead of leaving the user on an old frontend talking to a new backend.
// Version numbers only change on a real update (not on `bun --watch` dev restarts),
// so this won't fire on every backend hot-reload during development.
onWsReconnect(() => {
	// Back from a restart we were waiting for: load the new code, whatever the
	// version check would say.
	if (updateState.restartPhase !== 'idle') {
		window.location.reload();
		return;
	}
	if (!updateState.currentVersion) return;
	ws.http('system:check-update', {})
		.then(result => {
			if (result.currentVersion !== updateState.currentVersion) {
				debug.log('server', `Server version changed after reconnect (${updateState.currentVersion} -> ${result.currentVersion}), reloading`);
				window.location.reload();
			}
		})
		.catch(err => {
			debug.error('server', 'Version check after reconnect failed:', err);
		});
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

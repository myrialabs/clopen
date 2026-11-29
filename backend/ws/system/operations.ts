/**
 * System Operations
 *
 * HTTP endpoints for system-level operations:
 * - Clear all database data
 * - Check for package updates
 * - Run package update
 * - Restart the server onto the installed version
 */

import { t } from 'elysia';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createRouter } from '$shared/utils/ws-server';
import { closeDatabase, initializeDatabase } from '../../database';
import { debug } from '$shared/utils/logger';
import { ws } from '$backend/utils/ws';
import { getClopenDir } from '$backend/utils/index';
import { resetEnvironment } from '$backend/engine/adapters/claude/environment';
import { bootstrapAfterDbInit } from '$backend/bootstrap';
import { fetchReleaseNotes } from '$backend/update/release-notes';
import { fetchLatestManifest } from '$backend/update/registry';
import { getRestartReadiness, isInstalling, requestRestart, setInstalling } from '$backend/update/restart';
import { inContainer, updateEnv, updateInstallBlocker } from '$backend/update/install-method';
import { emptyDirectory } from '$backend/utils/empty-dir';
import { isNewerVersion } from '$shared/utils/semver';

/** In-memory flag: set after successful update, cleared on server restart */
let pendingUpdate: { fromVersion: string; toVersion: string } | null = null;

/** Read current version from package.json on disk (reflects the latest install, not necessarily what's loaded in memory) */
function readVersionFromDisk(): string {
	try {
		const packagePath = join(import.meta.dir, '..', '..', '..', 'package.json');
		const pkg = JSON.parse(readFileSync(packagePath, 'utf-8'));
		return pkg.version || '0.0.0';
	} catch {
		return '0.0.0';
	}
}

/**
 * Version actually loaded into this running process, captured once at module load.
 * If a `clopen update` CLI run (a separate process) updates package.json on disk
 * while this server keeps running, readVersionFromDisk() will report the new
 * version immediately even though this process is still executing the old code —
 * runningVersion lets us detect that drift and keep flagging "restart required".
 */
const runningVersion = readVersionFromDisk();

async function fetchLatestVersion(): Promise<string> {
	return (await fetchLatestManifest()).version;
}

const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** `bun add -g` the latest version, then mark the restart that applies it as pending. */
async function installLatest(): Promise<{ success: boolean; output: string; newVersion: string }> {
	debug.log('server', 'Running package update...');

	// Into the folder this Clopen runs from (install-method.ts), whatever the
	// service's environment says the global folder is.
	const proc = Bun.spawn(['bun', 'add', '-g', '@myrialabs/clopen@latest'], {
		stdout: 'pipe',
		stderr: 'pipe',
		env: updateEnv()
	});
	// A registry that stops answering would otherwise hold the install — and
	// with it every restart, which waits for installs to finish — forever.
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill();
	}, INSTALL_TIMEOUT_MS);

	const [stdout, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text()
	]);

	const exitCode = await proc.exited;
	clearTimeout(timer);
	const output = (stdout + '\n' + stderr).trim();

	if (timedOut) {
		throw new Error(`Update timed out after ${INSTALL_TIMEOUT_MS / 60_000} minutes: ${output}`);
	}
	if (exitCode !== 0) {
		throw new Error(`Update failed (exit code ${exitCode}): ${output}`);
	}

	const fromVersion = runningVersion;

	// What actually got installed — not a second registry read, which a
	// release published in between would get wrong. A server that does not run
	// from the global install (a checkout) sees no change on disk; for it the
	// registry is the only answer there is.
	const installed = readVersionFromDisk();
	const newVersion = installed !== runningVersion ? installed : await fetchLatestVersion();

	// Set pending restart flag (persists until server restarts)
	pendingUpdate = { fromVersion, toVersion: newVersion };

	// Broadcast to all connected clients
	ws.emit.global('system:update-completed', {
		fromVersion,
		toVersion: newVersion
	});

	debug.log('server', `Update completed. New version: ${newVersion}`);

	return { success: true, output, newVersion };
}

/**
 * Restart onto the version installed on disk, telling every tab first so it
 * waits instead of reporting a lost connection. Used by Restart now in the UI
 * and by `clopen update` (SIGUSR2, backend/index.ts). Throws when it can't.
 */
export async function restartOntoInstalled(): Promise<void> {
	// Exiting mid-install would leave a half-written package to start from.
	if (isInstalling()) throw new Error('An update is being installed; restart once it has finished');
	const readiness = await getRestartReadiness('installed');
	if (!readiness.available) {
		throw new Error(`Restart is not available here (${readiness.blocker})`);
	}
	debug.log('server', 'Restarting onto the installed version...');
	// Scheduled first: it throws if this process cannot restart, and then
	// no tab may be told to wait for a restart that is not coming.
	requestRestart();
	ws.emit.global('system:restarting', { toVersion: readVersionFromDisk(), tunnelHosts: readiness.tunnelHosts });
}

const restartReadinessSchema = t.Object({
	available: t.Boolean(),
	blocker: t.Optional(t.Union([
		t.Literal('unsupervised'),
		t.Literal('launcher-unknown'),
		t.Literal('launcher-changed'),
		t.Literal('bun-outdated')
	])),
	requiredBun: t.Optional(t.String()),
	runningBun: t.String(),
	activeChats: t.Number(),
	activeTerminals: t.Number(),
	tunnelHosts: t.Array(t.String())
});

export const operationsHandler = createRouter()
	// Check for package updates
	.http('system:check-update', {
		data: t.Object({}),
		response: t.Object({
			currentVersion: t.String(),
			latestVersion: t.String(),
			updateAvailable: t.Boolean(),
			pendingRestart: t.Boolean(),
			pendingUpdate: t.Optional(t.Object({
				fromVersion: t.String(),
				toVersion: t.String()
			})),
			/** Why an update can't be installed from here (a source checkout, a read-only install…). */
			installBlocker: t.Optional(t.String()),
			/** Runs in a container: a newer Bun comes from a newer image. */
			container: t.Boolean()
		})
	}, async () => {
		debug.log('server', `Checking for updates... running version: ${runningVersion}`);

		// If a `clopen update` CLI run (separate process) already updated package.json
		// on disk while this server kept running, the disk version won't match what's
		// actually loaded in memory. Treat that drift as an implicit pending restart.
		const diskVersion = readVersionFromDisk();
		if (pendingUpdate === null && diskVersion !== runningVersion) {
			pendingUpdate = { fromVersion: runningVersion, toVersion: diskVersion };
		}

		const latestVersion = await fetchLatestVersion();
		const updateAvailable = isNewerVersion(runningVersion, latestVersion);

		debug.log('server', `Latest version: ${latestVersion}, update available: ${updateAvailable}`);

		return {
			currentVersion: runningVersion,
			latestVersion,
			updateAvailable,
			pendingRestart: pendingUpdate !== null,
			pendingUpdate: pendingUpdate ?? undefined,
			installBlocker: updateInstallBlocker() ?? undefined,
			container: inContainer()
		};
	})

	// Clopen's releases from GitHub, newest first, parsed into grouped changes
	.http('system:get-release-notes', {
		data: t.Object({}),
		response: t.Array(t.Object({
			version: t.String(),
			tagName: t.String(),
			url: t.String(),
			publishedAt: t.String(),
			changes: t.Array(t.Object({
				kind: t.Union([t.Literal('feature'), t.Literal('improvement'), t.Literal('fix'), t.Literal('other')]),
				scope: t.Optional(t.String()),
				summary: t.String(),
				breaking: t.Boolean(),
				pullNumber: t.Optional(t.Number()),
				pullUrl: t.Optional(t.String())
			})),
			newContributors: t.Array(t.String()),
			notes: t.String()
		}))
	}, async () => fetchReleaseNotes())

	// Run package update
	.http('system:run-update', {
		data: t.Object({}),
		response: t.Object({
			success: t.Boolean(),
			output: t.String(),
			newVersion: t.String()
		})
	}, async () => {
		// One install at a time: two tabs pressing Update would run two
		// `bun add -g` into the same directory at once.
		if (isInstalling()) throw new Error('An update is already being installed');
		const blocker = updateInstallBlocker();
		if (blocker) throw new Error(blocker);
		setInstalling(true);
		try {
			return await installLatest();
		} finally {
			setInstalling(false);
		}
	})

	// Whether the server can restart onto `target` by itself (see backend/update/restart.ts)
	.http('system:restart-readiness', {
		data: t.Object({
			target: t.Union([t.Literal('installed'), t.Literal('latest')])
		}),
		response: restartReadinessSchema
	}, async ({ data }) => getRestartReadiness(data.target))

	// Restart onto the installed version. Every connected client is told first,
	// so each tab waits for the server instead of reporting a lost connection.
	.http('system:restart', {
		data: t.Object({}),
		response: t.Object({ restarting: t.Boolean() })
	}, async () => {
		await restartOntoInstalled();
		return { restarting: true };
	})

	// Clear all database data
	.http('system:clear-data', {
		data: t.Object({}),
		response: t.Object({
			cleared: t.Boolean(),
			tablesCount: t.Number()
		})
	}, async () => {
		debug.log('server', 'Clearing all data...');

		// Close database connection
		closeDatabase();

		// Delete entire clopen directory
		const clopenDir = getClopenDir();
		// Its contents, not the folder: it is often a volume's mount point. This
		// server's own server.json and logs stay — it is still running.
		await emptyDirectory(clopenDir, ['server.json', 'logs']);
		debug.log('server', 'Deleted clopen directory:', clopenDir);

		// Reset environment state
		resetEnvironment();

		// Reinitialize database from scratch (creates dir, db, migrations, seeders)
		await initializeDatabase();

		// Re-establish code-defined built-ins that migrations/seeders don't cover
		// (internal MCP servers like Browser Automation + the default engine).
		// The process stays alive across clear-data, so without this they'd vanish
		// until the next restart.
		bootstrapAfterDbInit();

		debug.log('server', 'All data cleared successfully');

		return {
			cleared: true,
			tablesCount: 0
		};
	});

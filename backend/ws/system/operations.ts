/**
 * System Operations
 *
 * HTTP endpoints for system-level operations:
 * - Clear all database data
 * - Check for package updates
 * - Update Clopen: install and restart, as one run (backend/update/run.ts)
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { closeDatabase, initializeDatabase } from '../../database';
import { debug } from '$shared/utils/logger';
import { getClopenDir } from '$backend/utils/index';
import { resetEnvironment } from '$backend/engine/adapters/claude/environment';
import { bootstrapAfterDbInit } from '$backend/bootstrap';
import { fetchReleaseNotes } from '$backend/update/release-notes';
import { fetchLatestManifest } from '$backend/update/registry';
import { getRestartReadiness } from '$backend/update/restart';
import { cancelUpdate, dismissUpdateFailure, getUpdateRun, startUpdate } from '$backend/update/run';
import { installedOverRunning, RUNNING_VERSION } from '$backend/update/versions';
import { inContainer, updateInstallBlocker } from '$backend/update/install-method';
import { emptyDirectory } from '$backend/utils/empty-dir';
import { isNewerVersion } from '$shared/utils/semver';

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
	activeTerminals: t.Number()
});

/** backend/update/run.ts UpdateRunState — every tab mirrors it. */
export const updateRunSchema = t.Object({
	phase: t.Union([t.Literal('idle'), t.Literal('waiting'), t.Literal('countdown'), t.Literal('updating'), t.Literal('failed')]),
	kind: t.Union([t.Literal('install'), t.Literal('restart'), t.Null()]),
	auto: t.Boolean(),
	fromVersion: t.String(),
	toVersion: t.Union([t.String(), t.Null()]),
	activeChats: t.Number(),
	countdownMs: t.Union([t.Number(), t.Null()]),
	step: t.Union([t.Literal('installing'), t.Literal('restarting'), t.Null()]),
	stepElapsedMs: t.Union([t.Number(), t.Null()]),
	installMs: t.Union([t.Number(), t.Null()]),
	restartsAfter: t.Boolean(),
	error: t.Union([t.String(), t.Null()])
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
			container: t.Boolean(),
			/** The update in progress, if any (backend/update/run.ts). */
			run: updateRunSchema
		})
	}, async () => {
		debug.log('server', `Checking for updates... running version: ${RUNNING_VERSION}`);

		// A version installed over this running server — by an update from here
		// that needs a restart by hand, or by `bun add -g` from outside — waits
		// for a restart. Read from disk each time: it is the fact, not a flag.
		const installed = installedOverRunning();

		const latestVersion = (await fetchLatestManifest()).version;
		const updateAvailable = isNewerVersion(RUNNING_VERSION, latestVersion);

		debug.log('server', `Latest version: ${latestVersion}, update available: ${updateAvailable}`);

		return {
			currentVersion: RUNNING_VERSION,
			latestVersion,
			updateAvailable,
			pendingRestart: installed !== null,
			pendingUpdate: installed ? { fromVersion: RUNNING_VERSION, toVersion: installed } : undefined,
			installBlocker: updateInstallBlocker() ?? undefined,
			container: inContainer(),
			run: getUpdateRun()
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

	// Whether the server can restart onto `target` by itself (see backend/update/restart.ts)
	.http('system:restart-readiness', {
		data: t.Object({
			target: t.Union([t.Literal('installed'), t.Literal('latest')])
		}),
		response: restartReadinessSchema
	}, async ({ data }) => getRestartReadiness(data.target))

	// The update in progress, for a tab that connects halfway through one
	.http('system:update-run', {
		data: t.Object({}),
		response: updateRunSchema
	}, async () => getUpdateRun())

	// Update Clopen: `install` the latest release, or `restart` onto the one
	// installed. Waits for replying chats unless `now`. Every tab follows the
	// run through system:update-run.
	.http('system:update-start', {
		data: t.Object({
			kind: t.Union([t.Literal('install'), t.Literal('restart')]),
			now: t.Optional(t.Boolean())
		}),
		response: updateRunSchema
	}, async ({ data }) => startUpdate({ kind: data.kind, now: data.now }))

	// Stop waiting or counting down ("Cancel", "Not now")
	.http('system:update-cancel', {
		data: t.Object({}),
		response: updateRunSchema
	}, async () => cancelUpdate())

	// Close the report of an update that did not finish
	.http('system:update-dismiss', {
		data: t.Object({}),
		response: updateRunSchema
	}, async () => dismissUpdateFailure())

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

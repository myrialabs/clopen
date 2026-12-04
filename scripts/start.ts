#!/usr/bin/env bun

/**
 * Production start script — resolves available port before starting backend.
 * Mirrors scripts/dev.ts: ensures port is truly available (IPv4 + IPv6)
 * before the backend binds, avoiding silent hangs from zombie processes.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { findAvailablePort, isPortInUse, waitForPortFree } from '../backend/utils/port-utils';
import { readRestartIntent } from '../shared/utils/restart-intent';
import { findRunningServer } from '../shared/utils/runtime-info';
import { restartOwnerFromEnv } from '../shared/utils/supervised-child';
import { FATAL_EXIT_CODE } from '../shared/utils/supervisor-protocol';

// The server this script starts is `Bun.main` for every git it runs, so git's
// credential/askpass helpers come back through here (see backend/index.ts).
// Answer them before resolving a port: with the server already listening, the
// port fallback below prints "Port … in use" to stdout, which git reads as a
// credential line and rejects, failing every HTTPS push, pull and fetch. A
// restart intent left by the server would also make the helper wait for a
// port it never binds.
{
	const { runGitHelper } = await import('../backend/git/identity/cli');
	const helperExit = await runGitHelper(process.argv.slice(2));
	if (helperExit !== null) process.exit(helperExit);
}

// A port someone asked for (--port, CLOPEN_PORT) is kept or refused, never
// swapped: a reverse proxy, a firewall rule or a bookmark points at exactly
// that port, and "using 9142 instead" would break all of them without a word.
// Only the default may move to the next free port, as on a laptop where
// something else already took 9141.
const explicitPort = Boolean(process.env.CLOPEN_PORT?.trim());
const desiredPort = explicitPort ? parseInt(process.env.CLOPEN_PORT!) : 9141;

// Restarted from the UI: come back on the exact port the open tabs are
// connected to, once the previous process has let go of it. Moving to the next
// free port would leave every tab reconnecting to nothing. The data directory
// is resolved here, not through backend/utils/env.ts, which reads NODE_ENV at
// import time — before it is set below.
const dataDir = process.env.CLOPEN_DATA_DIR?.trim() || join(homedir(), '.clopen');
const intent = readRestartIntent(dataDir, restartOwnerFromEnv());

// One Clopen per data directory: a second would run every scheduler and chat
// bot twice and write the same database. Say where the first one is.
const running = await findRunningServer(dataDir);
if (running) {
	console.error(`❌ Clopen is already running at ${running.localUrl} (pid ${running.pid}).`);
	console.error(`   Open that one, or stop it first. Data folder: ${dataDir}`);
	process.exit(FATAL_EXIT_CODE);
}

let port: number;
if (intent && (await waitForPortFree(intent.port))) {
	port = intent.port;
} else if (explicitPort && !intent) {
	if (await isPortInUse(desiredPort)) {
		console.error(`❌ Port ${desiredPort} is already in use by another program.`);
		console.error('   Choose another with --port (or CLOPEN_PORT), or stop what is using it.');
		process.exit(FATAL_EXIT_CODE);
	}
	port = desiredPort;
} else {
	const preferred = intent?.port ?? desiredPort;
	port = await findAvailablePort(preferred);
	if (port !== preferred) {
		console.log(`⚠️ Port ${preferred} in use, using ${port}`);
	}
}

// Set resolved values before importing backend (env.ts reads at import time)
process.env.CLOPEN_PORT = String(port);
process.env.CLOPEN_HOST = process.env.CLOPEN_HOST || 'localhost';
process.env.NODE_ENV = 'production';

await import('../backend/index.ts');

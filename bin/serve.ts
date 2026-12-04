#!/usr/bin/env bun

/**
 * The core: runs the Clopen server under supervision, for as long as Clopen
 * runs. Started by the launcher (bin/clopen.ts, shared/utils/launcher-shim.ts),
 * never by hand.
 *
 * It is what `clopen` itself used to be once the server started — the
 * supervisor, the log, the terminal output — moved out of the launcher so an
 * update can replace it: when the server restarts onto an update it exits with
 * RELOAD_EXIT_CODE, this core passes that up and exits, and the launcher
 * starts a fresh core from disk, which starts a fresh server.
 *
 * Its flags and configuration come from the launcher: the environment
 * (CLOPEN_PORT, CLOPEN_HOST, CLOPEN_DATA_DIR…) and `--open`.
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'fs';
import { join } from 'path';
import { stopOnSignals, stopRequestedBySignal, supervise } from '../shared/utils/process-supervisor';
import { watchParent } from '../shared/utils/process-tree';
import { LAUNCHER_GENERATION_ENV, LAUNCHER_PID_ENV, RELAUNCH_EXIT_CODE, RELOAD_EXIT_CODE } from '../shared/utils/launcher-protocol';
import { findRunningServer } from '../shared/utils/runtime-info';
import { PACKAGE_ROOT, TTY, cyan, dataDir, getVersion, openInBrowser, serverLogPath, startSpinner, stopSpinner } from './common';

/** 0 when Clopen starts; higher after each restart onto an update. */
const generation = Number(process.env[LAUNCHER_GENERATION_ENV]) || 0;
const launcherPid = Number(process.env[LAUNCHER_PID_ENV]) || 0;

/**
 * The server's output, also kept in `<dataDir>/logs/server.log` for
 * `clopen logs` — the one place to look when Clopen runs as a service with
 * nobody watching its terminal. Rotated at 5 MB, one old file kept.
 */
function serverLogWriter(): (chunk: Uint8Array) => void {
	const path = serverLogPath();
	const MAX_BYTES = 5 * 1024 * 1024;
	let size = 0;
	try {
		mkdirSync(join(dataDir(), 'logs'), { recursive: true });
		size = existsSync(path) ? statSync(path).size : 0;
	} catch {
		return () => {};
	}
	return (chunk) => {
		try {
			if (size + chunk.byteLength > MAX_BYTES) {
				renameSync(path, `${path}.1`);
				size = 0;
			}
			appendFileSync(path, chunk);
			size += chunk.byteLength;
		} catch {
			// A log that cannot be written must not stop Clopen.
		}
	};
}

async function serve() {
	console.log(generation === 0 ? `\n${cyan('Clopen')} v${getVersion()}\n` : `\n${cyan('Clopen')} v${getVersion()} — restarted onto the update\n`);

	// cwd is the package root so Bun picks up bunfig.toml, which preloads the
	// node:v8 isBuildingSnapshot shim before the backend's import graph — see
	// bunfig.toml and backend/utils/bun-compat.ts.
	const startScript = join(PACKAGE_ROOT, 'scripts/start.ts');

	startSpinner(generation === 0 ? 'Starting server...' : 'Starting the new version...');

	// Output is forwarded as-is, and kept for `clopen logs`; the first chunk
	// means the server is up.
	const writeLog = serverLogWriter();
	let spinnerActive = TTY;
	const forward = (target: NodeJS.WriteStream) => (chunk: Uint8Array) => {
		if (spinnerActive) {
			stopSpinner();
			spinnerActive = false;
		}
		writeLog(chunk);
		try {
			target.write(chunk);
		} catch {
			// The terminal is gone; the server keeps running regardless.
		}
	};

	// Once, when Clopen starts — not again after each restart onto an update.
	if (process.argv.includes('--open') && generation === 0) {
		void (async () => {
			for (let i = 0; i < 120; i++) {
				await Bun.sleep(500);
				const info = await findRunningServer(dataDir());
				if (info) {
					openInBrowser(info.localUrl);
					return;
				}
			}
		})();
	}

	// Supervised: its own process group, restarted if it stops without being
	// asked to, stopped with Ctrl+C / SIGTERM (e.g. `docker stop`) as before.
	// A reload or relaunch it asks for ends this core too — the launcher takes
	// it from there. See shared/utils/process-supervisor.ts.
	const server = supervise({
		name: 'server',
		cmd: ['bun', startScript],
		cwd: PACKAGE_ROOT,
		env: process.env,
		onStdout: forward(process.stdout),
		onStderr: forward(process.stderr),
		handOff: [RELOAD_EXIT_CODE, RELAUNCH_EXIT_CODE],
		log: (line) => {
			if (spinnerActive) {
				stopSpinner();
				spinnerActive = false;
			}
			writeLog(new TextEncoder().encode(`${line}\n`));
			console.error(line);
		},
		reportFile: join(dataDir(), 'logs', 'supervisor.log')
	});
	const stopAll = stopOnSignals([server]);

	// The launcher went without stopping this core — killed outright (kill -9,
	// Task Manager, an agent's tooling). Stop the server rather than run on,
	// unowned.
	if (launcherPid > 0) {
		watchParent(launcherPid, () => {
			console.error('[core] the clopen launcher is gone — stopping');
			void stopAll('SIGTERM');
		});
	}

	const code = await server.done;
	if (spinnerActive) stopSpinner();
	// A stop asked for by Ctrl+C (or a closed terminal) exits from its handler.
	if (!stopRequestedBySignal()) process.exit(code);
}

serve().catch((error) => {
	console.error(`✗ Clopen couldn't start: ${error instanceof Error ? error.message : error}`);
	process.exit(1);
});

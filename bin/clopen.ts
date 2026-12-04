#!/usr/bin/env bun

// Runtime guard — Bun only, reject Node.js and Deno
if (typeof globalThis.Bun === 'undefined') {
	console.error('Error: Clopen requires Bun runtime.');
	console.error('Node.js and Deno are not supported.');
	console.error('');
	console.error('Install Bun: https://bun.sh');
	console.error('Then run:    bun clopen');
	process.exit(1);
}

/**
 * The `clopen` launcher.
 *
 * Commands run in bin/cli.ts. Starting Clopen hands over to the core
 * (bin/serve.ts) in a process of its own, and this one stays behind only to
 * hold the terminal and start a fresh core from disk whenever the server
 * restarts onto an update — so updates apply without touching the terminal.
 * See shared/utils/launcher-protocol.ts.
 *
 * Keep this file as it is. Everything it imports up front is the launcher's
 * fingerprint (shared/utils/launcher-fingerprint.ts), and a release that
 * changes any of it makes every user restart `clopen` by hand to get it. New
 * behaviour goes in bin/cli.ts or bin/serve.ts, which load fresh every time.
 */

import { runLauncher } from '../shared/utils/launcher-shim';

const { runCli } = await import('./cli');
const start = await runCli(process.argv.slice(2));
if (start) process.exit(await runLauncher(start));

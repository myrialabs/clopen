#!/usr/bin/env bun

/**
 * Development script — runs backend and frontend side by side, each supervised.
 * Resolves a free port before spawning and passes it as CLOPEN_PORT, so the
 * Vite proxy and the Elysia backend agree on where each one listens.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { stopOnSignals, stopRequestedBySignal, supervise } from '../shared/utils/process-supervisor';
import { isPortInUse } from '../backend/utils/port-utils';
import { DEFAULT_DEV_PORT, DEV_BACKEND_OFFSET } from '../shared/constants/ports';

// One setting, CLOPEN_PORT: the page's port (Vite). The backend sits behind
// it DEV_BACKEND_OFFSET ports up, so both must be free — or both move.
// A .env copied from the old .env.example (Bun still loads it) sets
// CLOPEN_PORT=9141 for production beside CLOPEN_PORT_FRONTEND for dev: its
// dev port wins, so that checkout keeps opening where it did.
const legacy = process.env.CLOPEN_PORT_FRONTEND;
if (legacy) console.log('⚠️ CLOPEN_PORT_FRONTEND is no longer used — set CLOPEN_PORT, or delete the old .env');
const desired = parseInt(legacy || process.env.CLOPEN_PORT || '') || DEFAULT_DEV_PORT;
let port = desired;
while (await isPortInUse(port) || await isPortInUse(port + DEV_BACKEND_OFFSET)) {
	if (port - desired >= 8) throw new Error(`No free ports found from ${desired} (tried ${desired}–${port})`);
	port++;
}
if (port !== desired) {
	console.log(`⚠️ Port ${desired} in use, using ${port}`);
}

console.log(`Clopen (dev): http://localhost:${port} (backend ${port + DEV_BACKEND_OFFSET})`);
console.log();

const portEnv = {
	NODE_ENV: 'development',
	CLOPEN_PORT: String(port),
};

// Each child is supervised on its own (shared/utils/process-supervisor.ts):
// its own process group, restarted when it stops without being asked to, and
// stopped together on Ctrl+C. This used to be `concurrently` with
// `killOthersOn: ['failure']`, which turned one process killed from outside —
// the frontend, by a stray SIGTERM — into the whole dev server going down.
const env: Record<string, string | undefined> = { ...process.env, ...portEnv, FORCE_COLOR: '1' };
delete env.CLOPEN_PORT_FRONTEND;
delete env.CLOPEN_PORT_BACKEND;
const dataDir = process.env.CLOPEN_DATA_DIR?.trim() || join(homedir(), '.clopen-dev');
const reportFile = join(dataDir, 'logs', 'supervisor.log');

const COLORS = { backend: '\x1b[34m', frontend: '\x1b[32m' } as const;
const RESET = '\x1b[0m';

/** Prefix every line of a child's output with its colored name, like concurrently did. */
function prefixed(name: keyof typeof COLORS, target: NodeJS.WriteStream) {
	const prefix = `${COLORS[name]}[${name}]${RESET} `;
	const decoder = new TextDecoder();
	let pending = '';
	return (chunk: Uint8Array) => {
		pending += decoder.decode(chunk, { stream: true });
		const lines = pending.split('\n');
		pending = lines.pop() ?? '';
		if (lines.length > 0) target.write(lines.map((line) => prefix + line).join('\n') + '\n');
	};
}

const start = (name: keyof typeof COLORS, cmd: string[]) =>
	supervise({
		name,
		cmd,
		env,
		onStdout: prefixed(name, process.stdout),
		onStderr: prefixed(name, process.stderr),
		log: (line) => console.error(`${COLORS[name]}[${name}]${RESET} ${line}`),
		reportFile
	});

const supervisors = [
	start('backend', ['bun', '--watch', 'backend/index.ts']),
	start('frontend', ['bun', 'scripts/dev-frontend.ts'])
];
stopOnSignals(supervisors);

// A child that keeps failing is given up on; then there is no dev server left
// to run, so stop the other one too. A stop asked for by Ctrl+C (or a closed
// terminal) is finished, and exited, by the signal handler instead.
await Promise.race(supervisors.map((s) => s.done));
if (!stopRequestedBySignal()) {
	const codes = await Promise.all(supervisors.map((s) => s.stop()));
	process.exit(codes.find((code) => code !== 0) ?? 0);
}

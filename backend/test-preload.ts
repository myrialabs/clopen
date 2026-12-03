/**
 * Preloaded before every test file (`[test] preload` in bunfig.toml).
 *
 * `bun test` sets `NODE_ENV=test` only when the variable is unset, so a suite
 * started from an agent or terminal inside a running Clopen inherited that
 * server's `NODE_ENV=production` (and any `CLOPEN_DATA_DIR`) — and opened the
 * real database. `resolveDataDir()` already pins in-process state to
 * `~/.clopen-test` for a test run; this makes the environment agree, so the
 * port/dev flags match and every child process a test spawns (a `clopen`
 * subcommand, a git credential helper) lands in the same test directory.
 *
 * Deliberately imports nothing from the backend: `backend/utils/env.ts`
 * resolves `SERVER_ENV` at import time and must see these values first.
 */

import { join } from 'path';
import { homedir } from 'os';
import { beforeEach } from 'bun:test';

process.env.NODE_ENV = 'test';
process.env.CLOPEN_DATA_DIR = join(homedir(), '.clopen-test');

/**
 * Refuse a run without `--isolate`.
 *
 * The suite only passes isolated: without it every file shares one global
 * scope, and module mocks and global state leak from one file into the next.
 * Bun reads `--isolate` from the command line only (`[test] isolate` in
 * bunfig.toml is ignored), so `bun run test` is the one way to get it.
 *
 * Isolated, this preload runs again for every file, so `Bun.main` — the file
 * being run — never changes underneath it. Without isolation it runs once and
 * the second file shows up as a different `Bun.main`. A single file is
 * isolated by nature and passes.
 */
const preloadedFor = Bun.main;

beforeEach(() => {
	if (Bun.main === preloadedFor) return;
	process.stderr.write(
		'\nRefusing to run: bare `bun test` shares one global scope across files.\n' +
			'Use `bun run test` for the suite, or `bun run test <path|filter>` for a subset.\n\n'
	);
	process.exit(1);
});

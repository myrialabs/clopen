/**
 * The `clopen` launcher's loop, run for real: a launcher process with a
 * stand-in core that records what it saw and exits the way it is told to.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RELOAD_EXIT_CODE } from './launcher-protocol';

const posix = process.platform !== 'win32';
const dir = mkdtempSync(join(tmpdir(), 'clopen-launcher-shim-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error('timed out');
		await sleep(20);
	}
}

let counter = 0;

/**
 * A core that appends `{ generation, launcher, pgid }` to `record` when it
 * starts and each signal it gets, then runs `body` (core-side code: `generation`
 * and `log` are in scope).
 */
function core(body: string) {
	const name = `core-${++counter}`;
	const record = join(dir, `${name}.jsonl`);
	const file = join(dir, `${name}.ts`);
	writeFileSync(
		file,
		`const generation = Number(process.env.CLOPEN_LAUNCHER_GENERATION);
		const log = (entry: Record<string, unknown>) => require('node:fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify({ generation, ...entry }) + '\\n');
		const pgid = ${posix} ? Number(Bun.spawnSync(['ps', '-o', 'pgid=', '-p', String(process.pid)]).stdout.toString().trim()) : 0;
		log({ event: 'start', launcher: Number(process.env.CLOPEN_LAUNCHER_PID), pid: process.pid, pgid });
		${body}`
	);
	return {
		cmd: ['bun', file],
		entries: (): Record<string, unknown>[] =>
			existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
	};
}

/** A launcher process running `runLauncher` with `options`. */
function launch(options: Record<string, unknown>) {
	const script = join(dir, `launcher-${++counter}.ts`);
	writeFileSync(
		script,
		`import { runLauncher } from ${JSON.stringify(join(import.meta.dir, 'launcher-shim.ts'))};
		process.exit(await runLauncher(${JSON.stringify(options)}));`
	);
	return Bun.spawn(['bun', script], { stdout: 'pipe', stderr: 'pipe' });
}

describe('runLauncher', () => {
	test('starts a fresh core each time one asks for a reload, under the same launcher', async () => {
		const c = core(`process.exit(generation < 2 ? ${RELOAD_EXIT_CODE} : 0);`);
		const launcher = launch({ cmd: c.cmd });
		expect(await launcher.exited).toBe(0);
		const starts = c.entries();
		expect(starts.map((entry) => entry.generation)).toEqual([0, 1, 2]);
		expect(new Set(starts.map((entry) => entry.launcher))).toEqual(new Set([launcher.pid]));
		expect(new Set(starts.map((entry) => entry.pid)).size).toBe(3);
	});

	test("ends with the core's exit code", async () => {
		const c = core('process.exit(78);');
		expect(await launch({ cmd: c.cmd }).exited).toBe(78);
	});

	test('gives up on a core that keeps asking for reloads', async () => {
		const c = core(`process.exit(${RELOAD_EXIT_CODE});`);
		const launcher = launch({ cmd: c.cmd, maxReloads: 2 });
		expect(await launcher.exited).toBe(1);
		expect(c.entries()).toHaveLength(3);
		expect(await new Response(launcher.stderr).text()).toContain('Start it again with: clopen');
	});
});

describe.if(posix)('runLauncher signals', () => {
	/** A core that records each signal and exits on the second, or after the first when `once`. */
	const signalCore = (exitWith = 0, once = false) => core(`
		let seen = 0;
		for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
			log({ event: signal });
			if (${once} || ++seen === 2) process.exit(${exitWith});
		});
		setInterval(() => {}, 1000);`);

	test('runs the core out of the terminal\'s reach, in a process group of its own', async () => {
		const c = signalCore(0, true);
		const launcher = launch({ cmd: c.cmd });
		await waitFor(() => c.entries().length === 1);
		const [start] = c.entries();
		const launcherGroup = Number(Bun.spawnSync(['ps', '-o', 'pgid=', '-p', String(launcher.pid)]).stdout.toString().trim());
		expect(start.pgid).toBe(start.pid);
		expect(start.pgid).not.toBe(launcherGroup);
		launcher.kill('SIGTERM');
		expect(await launcher.exited).toBe(0);
	});

	test('forwards a Ctrl+C once, counting the copy a script runner sends 1 ms later as the same press', async () => {
		const c = signalCore();
		const launcher = launch({ cmd: c.cmd });
		await waitFor(() => c.entries().length === 1);

		// The press, and `bun run`'s copy of it.
		process.kill(launcher.pid, 'SIGINT');
		await sleep(1);
		process.kill(launcher.pid, 'SIGINT');
		await sleep(300);
		expect(c.entries().filter((entry) => entry.event === 'SIGINT')).toHaveLength(1);

		// A real second press goes through.
		process.kill(launcher.pid, 'SIGINT');
		expect(await launcher.exited).toBe(0);
		expect(c.entries().filter((entry) => entry.event === 'SIGINT')).toHaveLength(2);
	});

	test('forwards SIGTERM and SIGHUP', async () => {
		const c = signalCore();
		const launcher = launch({ cmd: c.cmd });
		await waitFor(() => c.entries().length === 1);
		process.kill(launcher.pid, 'SIGHUP');
		await waitFor(() => c.entries().some((entry) => entry.event === 'SIGHUP'));
		process.kill(launcher.pid, 'SIGTERM');
		expect(await launcher.exited).toBe(0);
		expect(c.entries().map((entry) => entry.event)).toEqual(['start', 'SIGHUP', 'SIGTERM']);
	});

	test('a stop that meets a reload ends Clopen instead of starting a new core', async () => {
		const c = signalCore(RELOAD_EXIT_CODE, true);
		const launcher = launch({ cmd: c.cmd });
		await waitFor(() => c.entries().length === 1);
		process.kill(launcher.pid, 'SIGINT');
		expect(await launcher.exited).toBe(0);
		await sleep(200);
		expect(c.entries().filter((entry) => entry.event === 'start')).toHaveLength(1);
	});

	test('a core whose launcher is killed outright sees it go', async () => {
		const marker = join(dir, 'launcher-gone');
		const c = core(`
			const { watchParent } = await import(${JSON.stringify(join(import.meta.dir, 'process-tree.ts'))});
			watchParent(Number(process.env.CLOPEN_LAUNCHER_PID), () => {
				require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'gone');
				process.exit(0);
			}, 50);
			setInterval(() => {}, 1000);`);
		const launcher = launch({ cmd: c.cmd });
		await waitFor(() => c.entries().length === 1);
		const [{ pid }] = c.entries();
		launcher.kill('SIGKILL');
		await waitFor(() => existsSync(marker));
		await waitFor(() => {
			try {
				process.kill(pid as number, 0);
				return false;
			} catch {
				return true;
			}
		});
	});
});

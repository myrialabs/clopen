/**
 * `clopen-detach <command>` — start a process that outlives the AI session
 * that started it.
 *
 * Every engine cleans up what its commands started when its run ends: Codex
 * kills the whole process group when `codex exec` exits, Copilot the group or
 * job object of its shell, Claude the tasks of its CLI. `nohup … &` stays in
 * that group and dies with it (verified with Codex). So this starts the
 * command detached — a new session on Unix, its own process group outside the
 * console on Windows — with its input closed and its output in a file, tells
 * the Clopen server about it, and returns at once. A small supervisor holds
 * the command and records how it ended (see supervise).
 *
 * The AI keeps its habits: `clopen-detach npm run dev > /tmp/dev.log 2>&1`
 * writes where it asked; without a redirect the output goes to a log of
 * Clopen's own, named on the way out, never to the engine's pipe (the engine
 * would wait on it forever).
 *
 * Run through a launcher Clopen writes into its data directory and names by
 * its full path to every engine (see launcher.ts) — no PATH involved, so no
 * shell, login profile or OS can hide it. Deliberately free of any Clopen
 * import beyond the shared constants, so it starts in milliseconds.
 */

import { spawn } from 'node:child_process';
import { fstatSync, mkdirSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DETACH_COMMAND, DETACH_DIR_ENV, type DetachRegistration } from './detach-shared';

const isWindows = process.platform === 'win32';

function isFile(fd: number): boolean {
	try {
		return fstatSync(fd).isFile();
	} catch {
		return false;
	}
}

/** Quote one argument for a command line run by the platform shell. */
function quote(arg: string): string {
	if (/^[\w@%+=:,./\\-]+$/.test(arg)) return arg;
	return isWindows ? `"${arg.replace(/"/g, '""')}"` : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * How to run what was asked. One argument with spaces is a command line
 * (`clopen-detach "cd web && npm run dev"`) and goes to the shell; separate
 * arguments are run as they are. Windows always goes through the shell —
 * `npm` there is `npm.cmd`, which only the shell finds.
 */
export function plan(args: string[]): { command: string; file: string; args: string[]; shell: boolean } {
	if (args.length === 1 && /\s/.test(args[0])) return { command: args[0], file: args[0], args: [], shell: true };
	const command = args.map(quote).join(' ');
	if (isWindows) return { command, file: command, args: [], shell: true };
	return { command: args.join(' '), file: args[0], args: args.slice(1), shell: false };
}

/**
 * The supervisor: the detached process Clopen lists. It runs the command,
 * passes a stop on to it, and records how it ended — `exits/<its pid>.json` —
 * since nothing else can tell a server that crashed from one that finished.
 * Started in the detach directory, where an empty bunfig keeps the project's
 * `preload` out; the command itself runs in the caller's directory.
 */
function supervise(dir: string, cwd: string, args: string[]): void {
	const { command, file, args: argv, shell } = plan(args);
	const record = (exit: { code: number | null; signal: string | null; error?: string }) => {
		try {
			const exits = join(dir, 'exits');
			mkdirSync(exits, { recursive: true });
			writeFileSync(join(exits, `${process.pid}.json`), JSON.stringify({ ...exit, endedAt: Date.now() }));
		} catch {
			// Unrecorded, the end still shows; only how it ended is unknown.
		}
	};

	const child = spawn(file, argv, { cwd, env: process.env, shell, stdio: 'inherit', windowsHide: true });
	child.once('error', (error) => {
		process.stderr.write(`${DETACH_COMMAND}: could not start ${command}: ${error.message}\n`);
		record({ code: 127, signal: null, error: error.message });
		process.exit(127);
	});
	// A stop reaches everything the command started, not just the command: a
	// `kill <pid>` that ended `make` or `sh` but left the node and beam under it
	// would keep the ports taken. On Unix the supervisor leads its own process
	// group (it was started detached), so the group is exactly what it started;
	// on Windows taskkill walks the tree.
	let stopping = false;
	for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
		process.on(signal, () => {
			if (stopping) return;
			stopping = true;
			if (isWindows) {
				spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
				return;
			}
			try {
				process.kill(-process.pid, signal);
			} catch {
				child.kill(signal);
			}
		});
	}
	child.once('exit', (code, signal) => {
		record({ code, signal });
		process.exit(code ?? 1);
	});
}

function main(): void {
	const args = process.argv.slice(2);
	// Set by the launcher, which knows its own directory (launcher.ts).
	const dir = process.env[DETACH_DIR_ENV] || join(tmpdir(), 'clopen-detach');

	if (args[0] === '--supervise') {
		supervise(dir, args[1], args.slice(2));
		return;
	}
	if (args.length === 0) {
		process.stderr.write(`usage: ${DETACH_COMMAND} <command> [args...]\n`);
		process.exit(2);
	}

	const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

	// Output: where the caller redirected it, else a log of our own.
	let logPath: string | null = null;
	let out: number;
	let err: number;
	if (isFile(1)) {
		out = 1;
		err = isFile(2) ? 2 : 1;
	} else {
		mkdirSync(join(dir, 'logs'), { recursive: true });
		logPath = join(dir, 'logs', `${id}.log`);
		out = openSync(logPath, 'a');
		err = out;
	}

	const { command } = plan(args);
	const supervisor = spawn(process.execPath, [import.meta.path, '--supervise', process.cwd(), ...args], {
		cwd: dir,
		env: process.env,
		detached: true,
		stdio: ['ignore', out, err],
		windowsHide: true
	});

	supervisor.once('error', (error) => {
		process.stderr.write(`${DETACH_COMMAND}: could not start ${command}: ${error.message}\n`);
		process.exit(127);
	});

	supervisor.once('spawn', () => {
		const pid = supervisor.pid!;
		supervisor.unref();

		const registration: DetachRegistration = { id, pid, command, cwd: process.cwd(), logPath, startedAt: Date.now() };
		try {
			const inbox = join(dir, 'inbox');
			mkdirSync(inbox, { recursive: true });
			// Written whole, then renamed: the server never reads half a file.
			const partial = join(inbox, `${id}.tmp`);
			writeFileSync(partial, JSON.stringify(registration));
			renameSync(partial, join(inbox, `${id}.json`));
		} catch {
			// Unregistered, it still runs — Clopen just does not list it.
		}

		const stop = isWindows ? `taskkill /PID ${pid} /T /F` : `kill ${pid}`;
		const where = logPath ? ` Output: ${logPath}.` : '';
		const note = `Started ${command} (pid ${pid}); it keeps running after this session.${where} Stop it from Clopen, or with: ${stop}\n`;
		// Into the caller's output unless that is the log it redirected to.
		if (!isFile(1)) process.stdout.write(note);
		else if (!isFile(2)) process.stderr.write(note);
		process.exit(0);
	});
}

if (import.meta.main) main();

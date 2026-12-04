/**
 * The `clopen` launcher's whole job once Clopen is starting: run the core
 * (bin/serve.ts), start a fresh one from disk whenever it asks for a reload,
 * and pass the terminal's signals down. See launcher-protocol.ts for the three
 * processes and why this one stays small.
 *
 * Everything here is in the launcher's fingerprint (launcher-fingerprint.ts):
 * an update that changes a byte of it needs a manual restart of `clopen`. What
 * can live in the core, does — the supervisor, the log, the diagnostics.
 *
 * Signals, the one part that differs by platform:
 *
 * - **POSIX.** The core runs in its own session, so the terminal reaches only
 *   this process: Ctrl+C, a closed terminal (SIGHUP) and a SIGTERM (systemd,
 *   `docker stop`, launchd) arrive here and are forwarded to the core, once
 *   each. The core decides what they mean, as it did when it was the launcher.
 *   `bun run` and `bun x` forward their copy of the first Ctrl+C, so the same
 *   signal twice within DUPLICATE_MS is one press, not a second "force" press.
 * - **Windows.** The console delivers Ctrl+C and its close to every process
 *   attached to it, the core included, and a forwarded signal there terminates
 *   a process outright instead of letting it shut down. So nothing is
 *   forwarded; the launcher only notes that a stop is under way.
 *
 * Builtins and launcher-protocol.ts only.
 */

import { LAUNCHER_GENERATION_ENV, LAUNCHER_PID_ENV, RELAUNCH_EXIT_CODE, RELOAD_EXIT_CODE } from './launcher-protocol';

type Subprocess = ReturnType<typeof Bun.spawn>;

export interface LauncherOptions {
	/** The core: started at once, and again from disk after each reload. */
	cmd: string[];
	cwd?: string;
	env?: Record<string, string | undefined>;
	/** A core asking for more than this many reloads in `reloadWindowMs` is given up on. Default 5 per 60 s. */
	maxReloads?: number;
	reloadWindowMs?: number;
}

const IS_WINDOWS = process.platform === 'win32';
const DUPLICATE_MS = 100;
const SIGNAL_EXIT: Record<string, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

/** Run the core until it is done; resolves with the exit code for the launcher. */
export async function runLauncher(options: LauncherOptions): Promise<number> {
	const maxReloads = options.maxReloads ?? 5;
	const reloadWindowMs = options.reloadWindowMs ?? 60_000;

	let core: Subprocess | null = null;
	/** The signal that is stopping Clopen; no core is started after it. */
	let stopSignal: NodeJS.Signals | null = null;
	let last: { signal: NodeJS.Signals; at: number } | null = null;
	// Read below, once every handler is in place (as in process-supervisor.ts:
	// the first touch of process.stdout is not instant).
	let hangupStops = false;

	const say = (line: string) => {
		try {
			process.stderr.write(`${line}\n`);
		} catch {
			// The terminal is gone.
		}
	};

	const onSignal = (signal: NodeJS.Signals) => {
		const now = Date.now();
		if (last && last.signal === signal && now - last.at < DUPLICATE_MS) return;
		last = { signal, at: now };
		// A closed terminal stops Clopen only if it was started from one; under
		// nohup or a service the core ignores it, and so does the reload loop.
		if (signal !== 'SIGHUP' || hangupStops) stopSignal ??= signal;
		const running = core !== null && core.exitCode === null && core.signalCode === null;
		if (!running) {
			// Between two cores: nothing to stop but this.
			if (stopSignal) process.exit(SIGNAL_EXIT[stopSignal]);
			return;
		}
		if (IS_WINDOWS) return;
		try {
			process.kill(core!.pid, signal);
		} catch {
			// It exited meanwhile.
		}
	};
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => onSignal(signal));
	hangupStops = process.stdout.isTTY === true;
	for (const stream of [process.stdout, process.stderr]) {
		stream.on('error', () => {
			// EIO/EPIPE once the terminal is gone.
		});
	}

	const reloads: number[] = [];
	for (let generation = 0; ; generation++) {
		if (stopSignal) return SIGNAL_EXIT[stopSignal];
		const current = Bun.spawn(options.cmd, {
			cwd: options.cwd,
			env: {
				...(options.env ?? process.env),
				[LAUNCHER_PID_ENV]: String(process.pid),
				[LAUNCHER_GENERATION_ENV]: String(generation)
			} as Record<string, string>,
			stdin: 'ignore',
			stdout: 'inherit',
			stderr: 'inherit',
			// Its own session on POSIX, out of the terminal's reach (see above).
			// On Windows `detached` means a console of its own: left as is.
			...(IS_WINDOWS ? {} : { detached: true })
		} as Parameters<typeof Bun.spawn>[1]) as Subprocess;
		core = current;
		const code = await current.exited;

		if (code === RELOAD_EXIT_CODE && current.signalCode === null && !stopSignal) {
			const now = Date.now();
			while (reloads.length > 0 && now - reloads[0] > reloadWindowMs) reloads.shift();
			if (reloads.length >= maxReloads) {
				say(`Clopen asked to restart ${reloads.length + 1} times within ${reloadWindowMs / 1000}s — stopping. Start it again with: clopen`);
				return 1;
			}
			reloads.push(now);
			continue;
		}
		// Stopped while it was asking for a reload: the stop wins, and it was clean.
		if (code === RELOAD_EXIT_CODE && stopSignal) return 0;
		if (code === RELAUNCH_EXIT_CODE) {
			say('Clopen stopped to finish an update. Start it again with: clopen');
			return code;
		}
		if (generation > 0 && !stopSignal && code !== 0) {
			say(`Clopen stopped after restarting onto an update (exit ${code ?? current.signalCode}). Start it again with: clopen`);
		}
		return code ?? 1;
	}
}

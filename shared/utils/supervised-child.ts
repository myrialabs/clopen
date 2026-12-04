/**
 * The child's side of supervision (the server, the dev frontend). The
 * supervisor's side is process-supervisor.ts, which the core (bin/serve.ts)
 * and the dev runner load.
 */

import { SUPERVISOR_PID_ENV } from './supervisor-protocol';
import { LAUNCHER_GENERATION_ENV, LAUNCHER_PID_ENV } from './launcher-protocol';

let supervised = false;
let supervisor = 0;
let launcher = 0;

/**
 * Whether this process runs under a supervisor that will start it again —
 * read by watchSupervisor, so only meaningful after that has been called.
 */
export function isSupervised(): boolean {
	return supervised;
}

/** The supervising process, or 0 when there is none. Same caveat as isSupervised. */
export function supervisorPid(): number {
	return supervisor;
}

/**
 * The `clopen` launcher above the supervisor (launcher-protocol.ts), or 0 —
 * the dev runner, or a launcher from before there was one. A restart then
 * replaces the supervisor as well (RELOAD_EXIT_CODE). Same caveat as isSupervised.
 */
export function launcherPid(): number {
	return launcher;
}

/**
 * Who a restart intent (restart-intent.ts) is addressed to: the launcher, which
 * stays while the supervisor below it is replaced, or else the supervisor.
 */
export function restartOwner(): number {
	return launcher || supervisor;
}

/** restartOwner() for a process that reads it before watchSupervisor has run (scripts/start.ts). */
export function restartOwnerFromEnv(env: Record<string, string | undefined> = process.env): number {
	return Number(env[LAUNCHER_PID_ENV]) || Number(env[SUPERVISOR_PID_ENV]) || 0;
}

/**
 * In a supervised child: run `onGone` once the supervisor that started it is
 * gone (its parent pid changes), so the child does not outlive an ungraceful
 * end of its supervisor. The variables are removed from the environment at
 * once: everything the child starts inherits them — terminal shells included —
 * and a dev server started from one would otherwise watch the wrong supervisor.
 */
export function watchSupervisor(onGone: () => void, pollMs = 1000): void {
	const pid = Number(process.env[SUPERVISOR_PID_ENV]);
	const launcherFromEnv = Number(process.env[LAUNCHER_PID_ENV]);
	for (const name of [SUPERVISOR_PID_ENV, LAUNCHER_PID_ENV, LAUNCHER_GENERATION_ENV]) delete process.env[name];
	if (!(pid > 0) || process.ppid !== pid) return;
	supervised = true;
	supervisor = pid;
	launcher = launcherFromEnv > 0 ? launcherFromEnv : 0;
	const timer = setInterval(() => {
		if (process.ppid === pid) return;
		clearInterval(timer);
		onGone();
	}, pollMs);
	timer.unref?.();
}

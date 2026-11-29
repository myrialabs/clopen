/**
 * The child's side of supervision (the server, the dev frontend). The
 * supervisor's side is process-supervisor.ts, which the launcher loads; this
 * file is not, so changing it never counts as a launcher change.
 */

import { SUPERVISOR_PID_ENV } from './supervisor-protocol';

let supervised = false;
let supervisor = 0;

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
 * In a supervised child: run `onGone` once the supervisor that started it is
 * gone (its parent pid changes), so the child does not outlive an ungraceful
 * end of its supervisor. The variable is removed from the environment at once:
 * everything the child starts inherits it — terminal shells included — and a
 * dev server started from one would otherwise watch the wrong supervisor.
 */
export function watchSupervisor(onGone: () => void, pollMs = 1000): void {
	const pid = Number(process.env[SUPERVISOR_PID_ENV]);
	delete process.env[SUPERVISOR_PID_ENV];
	if (!(pid > 0) || process.ppid !== pid) return;
	supervised = true;
	supervisor = pid;
	const timer = setInterval(() => {
		if (process.ppid === pid) return;
		clearInterval(timer);
		onGone();
	}, pollMs);
	timer.unref?.();
}

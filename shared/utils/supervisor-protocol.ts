/**
 * What a supervisor (process-supervisor.ts, in the launcher) and the child it
 * runs (supervised-child.ts, in the server) agree on.
 *
 * Kept apart from both sides on purpose: the launcher's fingerprint
 * (launcher-fingerprint.ts) covers every file the launcher loads, so the
 * server-side half living in the same file made every server-only change look
 * like a launcher change. This contract is shared, so a change here does need
 * a new launcher — and is counted as one.
 */

/** Tells a supervised child which process supervises it. */
export const SUPERVISOR_PID_ENV = 'CLOPEN_SUPERVISOR_PID';

/**
 * The exit code a supervised child uses to ask for a fresh copy of itself.
 * 75 is EX_TEMPFAIL: "try again". A supervisor that predates it treats the
 * exit as a crash and restarts after its usual delay, which still works.
 */
export const RESTART_EXIT_CODE = 75;

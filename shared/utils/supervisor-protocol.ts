/**
 * What a supervisor (process-supervisor.ts, in the core or the dev runner) and
 * the child it runs (supervised-child.ts, in the server) agree on. Both sides
 * are read from disk again on every restart onto an update, so this can change
 * with them; what the launcher above the core agrees on is
 * launcher-protocol.ts.
 */

/** Tells a supervised child which process supervises it. */
export const SUPERVISOR_PID_ENV = 'CLOPEN_SUPERVISOR_PID';

/**
 * The exit code a supervised child uses to ask for a fresh copy of itself.
 * 75 is EX_TEMPFAIL: "try again". A supervisor that predates it treats the
 * exit as a crash and restarts after its usual delay, which still works.
 * Under the launcher the server asks for RELOAD_EXIT_CODE instead, which
 * replaces the supervisor too (launcher-protocol.ts).
 */
export const RESTART_EXIT_CODE = 75;

/**
 * The exit code a supervised child uses when it cannot start as configured —
 * its port is taken, another Clopen runs on the same data, the data is from a
 * newer Clopen. Starting it again would fail the same way, so the supervisor
 * stops and exits with this code instead of retrying. 78 is EX_CONFIG.
 */
export const FATAL_EXIT_CODE = 78;

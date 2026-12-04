/**
 * What the `clopen` launcher (bin/clopen.ts, launcher-shim.ts) and the
 * processes below it agree on.
 *
 * Clopen runs as three processes:
 *
 *   launcher (bin/clopen.ts)  holds the terminal; tiny, and almost never changes
 *   └─ core (bin/serve.ts)    supervises the server, writes the log
 *      └─ server              scripts/start.ts → backend/index.ts
 *
 * The launcher is the one process an update cannot replace without the user
 * pressing Ctrl+C, so everything that changes lives below it: the core and the
 * server are both read from disk again whenever the server asks for a reload.
 * This file is part of the launcher's fingerprint (launcher-fingerprint.ts):
 * changing it costs every user a manual restart, so it stays small.
 *
 * Builtins only — the launcher imports this.
 */

/** The launcher's pid. Stays the same across reloads, so a restart intent can be addressed to it. */
export const LAUNCHER_PID_ENV = 'CLOPEN_LAUNCHER_PID';

/** How many times the launcher has started a fresh core: 0 for the first. */
export const LAUNCHER_GENERATION_ENV = 'CLOPEN_LAUNCHER_GENERATION';

/**
 * Exit code that asks the launcher for a fresh core, read from disk — and the
 * core starts a fresh server. The server ends with it to restart onto an
 * update; the core passes it up. 76 sits next to RESTART_EXIT_CODE (75), which
 * only restarts the server, for a supervisor with no launcher above it.
 */
export const RELOAD_EXIT_CODE = 76;

/**
 * Exit code that asks for a fresh launcher too: the launcher exits with it
 * and the service manager that started it (systemd, launchd) starts it again.
 * Used only when that is certain (backend/update/restart.ts) — for an update
 * that changes the launcher itself.
 */
export const RELAUNCH_EXIT_CODE = 77;

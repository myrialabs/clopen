/**
 * Install `clopen-detach` and say how to call it.
 *
 * Called once at startup, before any engine runs. The command is written into
 * the data directory and every engine is told its FULL path (see
 * detachGuidance) — nothing goes on PATH. PATH cannot be trusted across
 * shells: macOS login shells move /usr/bin first (path_helper), Debian's
 * /etc/profile replaces PATH outright, so a name looked up there would be
 * found in one shell and not the next. A full path runs the same in every
 * shell, login or not, on every platform.
 *
 * The launcher runs this Clopen's own runtime on detach.ts — whichever runtime
 * and checkout are running are by definition the ones that work — with an
 * empty bunfig, so a `preload` in the project the AI works in never runs.
 */

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SERVER_ENV } from '../utils/env';
import { debug } from '$shared/utils/logger';
import { DETACH_COMMAND, DETACH_DIR_ENV } from './detach-shared';

const isWindows = process.platform === 'win32';

/** The directory shared with the command: the command itself, `inbox/`, `logs/`. */
export function detachDir(): string {
	return join(SERVER_ENV.DATA_DIR, 'detach');
}

export function inboxDir(): string {
	return join(detachDir(), 'inbox');
}

/** The POSIX launcher (also what bash runs on Windows, e.g. Git Bash). */
function posixLauncherPath(): string {
	return join(detachDir(), DETACH_COMMAND);
}

/** The Windows launcher, for PowerShell and cmd. */
function windowsLauncherPath(): string {
	return join(detachDir(), `${DETACH_COMMAND}.cmd`);
}

const posixQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** A path as a POSIX shell word: `~/…` under the home directory when it needs no quoting. */
function posixWord(path: string): string {
	const home = homedir();
	const relative = path.startsWith(`${home}/`) ? path.slice(home.length + 1) : null;
	if (relative !== null && /^[\w@%+=:,./-]+$/.test(relative)) return `~/${relative}`;
	return /^[\w@%+=:,./-]+$/.test(path) ? path : posixQuote(path);
}

/** A Windows path as Git Bash sees it: `C:\Users\a` → `/c/Users/a`. */
function gitBashPath(path: string): string {
	return path.replace(/^([A-Za-z]):[\\/]/, (_m, drive: string) => `/${drive.toLowerCase()}/`).replace(/\\/g, '/');
}

export function installDetach(): void {
	const dir = detachDir();
	const runtime = process.execPath;
	const script = join(import.meta.dir, 'detach.ts');
	const config = join(dir, 'bunfig.toml');

	try {
		mkdirSync(join(dir, 'inbox'), { recursive: true });
		mkdirSync(join(dir, 'logs'), { recursive: true });
		writeFileSync(config, '');
		// The launcher names its own directory: where registrations go never
		// depends on what environment an engine passes to its shell.
		const posix = isWindows
			? `#!/bin/sh\n${DETACH_DIR_ENV}=${posixQuote(gitBashPath(dir))} exec ${posixQuote(gitBashPath(runtime))} --config=${posixQuote(config)} ${posixQuote(script)} "$@"\n`
			: `#!/bin/sh\n${DETACH_DIR_ENV}=${posixQuote(dir)} exec ${posixQuote(runtime)} --config=${posixQuote(config)} ${posixQuote(script)} "$@"\n`;
		writeFileSync(posixLauncherPath(), posix);
		chmodSync(posixLauncherPath(), 0o755);
		if (isWindows) {
			writeFileSync(
				windowsLauncherPath(),
				`@echo off\r\nsetlocal\r\nset "${DETACH_DIR_ENV}=${dir}"\r\n"${runtime}" --config="${config}" "${script}" %*\r\n`
			);
		}
	} catch (error) {
		debug.error('chat', `Could not install ${DETACH_COMMAND}:`, error);
		return;
	}

	debug.log('chat', `${DETACH_COMMAND} installed in ${dir}`);
}

/**
 * The one instruction every engine gets, naming the command by its full path
 * in the form each shell on this platform runs.
 */
export function detachGuidance(): string {
	const lead =
		'A process that must keep running after your reply (a dev server, a watcher) must be started through ' +
		`Clopen's ${DETACH_COMMAND} command — it outlives this session, while anything else you start ends with it. ` +
		'Call it by its full path, exactly as written here, followed by the command. Redirect its output to a log as ' +
		'usual, or leave it and it prints the log it writes to:';
	if (!isWindows) {
		return `${lead}\n${posixWord(posixLauncherPath())} npm run dev > /tmp/dev.log 2>&1`;
	}
	return [
		lead,
		`PowerShell: & "${windowsLauncherPath()}" npm run dev`,
		`cmd: "${windowsLauncherPath()}" npm run dev`,
		`bash: ${posixQuote(gitBashPath(posixLauncherPath()))} npm run dev > /tmp/dev.log 2>&1`
	].join('\n');
}

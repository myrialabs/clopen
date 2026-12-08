import { join, resolve } from 'path';
import { homedir } from 'os';
import { SERVER_ENV, isTestRun } from './env';

/**
 * Returns the Clopen data directory.
 * - development: ~/.clopen-dev
 * - test:        ~/.clopen-test  (never the real one — see resolveDataDir)
 * - production:  ~/.clopen
 * - `CLOPEN_DATA_DIR` overrides all of the above.
 *
 * The value is resolved once at import time in `SERVER_ENV.DATA_DIR`; this is
 * only a named accessor for it, so every caller sees the same directory for the
 * lifetime of the process.
 */
export function getClopenDir(): string {
	return SERVER_ENV.DATA_DIR;
}

/**
 * Returns the isolated per-engine config/home directory under
 * `{clopenDir}/engine/{engine}/user/`.
 *
 * Every engine's runtime state (credentials, sessions, logs) is redirected
 * here via that engine's home/config env var (CLAUDE_CONFIG_DIR, CODEX_HOME,
 * COPILOT_HOME, QWEN_RUNTIME_DIR, XDG_* for OpenCode) so Clopen never mixes
 * its data with the user's own global CLI usage (~/.codex, ~/.copilot, …).
 *
 * Grouped under an `engine/` parent so all AI-engine state sits in one place,
 * separate from Clopen's other data dirs (snapshots, etc.).
 */
export function getEngineUserConfigDir(engine: string): string {
	return join(getClopenDir(), 'engine', engine, 'user');
}

/**
 * The user's home directory, where the folders shared with other tools live
 * (`~/.agents/skills`, `~/.claude/skills`, …).
 *
 * A test run gets a stand-in under its own data dir instead: those folders
 * belong to the user and every CLI on the machine, so a suite that creates,
 * moves or deletes skills must never reach the real ones.
 */
export function getUserHomeDir(): string {
	return isTestRun() ? join(getClopenDir(), 'home') : homedir();
}

/**
 * Resolve a path to an OS-native absolute path.
 * On Windows: resolves relative paths, prepends drive letter, converts to backslashes.
 * On POSIX: returns path as-is (already absolute from OS perspective).
 */
export function resolveOsPath(projectPath: string): string {
	let resolved = projectPath;
	if (process.platform === 'win32') {
		if (!projectPath.match(/^[A-Za-z]:\\/)) {
			if (projectPath.startsWith('\\')) {
				const currentDrive = process.cwd().substring(0, 2);
				resolved = currentDrive + projectPath;
			} else {
				resolved = resolve(projectPath);
			}
		}
		resolved = resolved.replace(/\//g, '\\');
	}
	return resolved;
}

/**
 * How this Clopen was installed — which decides how it updates.
 *
 * - `global`: `bun add -g @myrialabs/clopen` (the documented install, and what
 *   the official Docker image does inside its volume). Updates in place with
 *   `bun add -g`, then a restart.
 * - `source`: a checkout run with `bun run start` (a platform deploying the
 *   repository). `bun add -g` would install a copy nothing runs; the update
 *   is `git pull` and a redeploy.
 * - `managed`: something else owns the files — the desktop app, which sets
 *   CLOPEN_INSTALL_METHOD=managed and updates them itself.
 *
 * Inside a container (`container: true`) the same rules apply, but a newer Bun
 * comes from a newer image, not `bun upgrade`.
 */

import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export type InstallMethod = 'global' | 'source' | 'managed';

const PACKAGE_ROOT = resolve(import.meta.dir, '..', '..');

/**
 * The global package folder this Clopen was installed into — taken from where
 * the running files are, not from the environment. A service started without
 * the installing shell's BUN_INSTALL would otherwise send `bun add -g` to
 * another folder and update a copy nothing runs.
 */
export function installGlobalDir(packageRoot = PACKAGE_ROOT): string {
	const marker = `${sep}node_modules${sep}`;
	const at = packageRoot.lastIndexOf(marker);
	if (at > 0) return packageRoot.slice(0, at);
	const explicit = process.env.BUN_INSTALL_GLOBAL_DIR?.trim();
	if (explicit) return resolve(explicit);
	return resolve(process.env.BUN_INSTALL?.trim() || join(homedir(), '.bun'), 'install', 'global');
}

/** The environment for `bun add -g` that updates this install in place. */
export function updateEnv(): Record<string, string> {
	return { ...(process.env as Record<string, string>), BUN_INSTALL_GLOBAL_DIR: installGlobalDir() };
}

export function detectInstallMethod(packageRoot = PACKAGE_ROOT): InstallMethod {
	if (process.env.CLOPEN_INSTALL_METHOD?.trim() === 'managed') return 'managed';
	if (existsSync(join(packageRoot, '.git'))) return 'source';
	return packageRoot.includes(`${sep}node_modules${sep}`) ? 'global' : 'source';
}

/** Whether Clopen runs in a container (Docker, Podman, Kubernetes). */
export function inContainer(): boolean {
	if (process.env.CLOPEN_CONTAINER === '1' || existsSync('/.dockerenv') || existsSync('/run/.containerenv')) return true;
	try {
		return /docker|kubepods|containerd|libpod/.test(readFileSync('/proc/1/cgroup', 'utf-8'));
	} catch {
		return false;
	}
}

/**
 * Why an update cannot be installed from here, in a sentence a person can act
 * on — or null when it can. Checked before anything is downloaded.
 */
export function updateInstallBlocker(method = detectInstallMethod()): string | null {
	if (method === 'managed') return 'Updates come from the Clopen app.';
	if (method === 'source') return 'This Clopen runs from source. Update it with git pull and restart.';
	const dir = installGlobalDir();
	try {
		accessSync(existsSync(dir) ? dir : resolve(dir, '..'), constants.W_OK);
		return null;
	} catch {
		return `Clopen's install folder (${dir}) isn't writable by this user. Update as the user who installed it.`;
	}
}

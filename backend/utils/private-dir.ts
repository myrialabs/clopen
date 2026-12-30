/**
 * The data folder belongs to the user Clopen runs as, and to nobody else on
 * the machine: it holds every chat, engine sign-ins and the key that opens
 * stored passwords. Created with the usual umask it was readable by every
 * account on a shared server.
 */

import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { debug } from '$shared/utils/logger';

/** Create `path` if needed and close it to other users. Older installs are closed too. */
export function ensurePrivateDir(path: string): void {
	mkdirSync(path, { recursive: true });
	if (process.platform === 'win32') return;
	try {
		// In a container the group stays: Kubernetes (fsGroup) and OpenShift give
		// the volume to a group, and the next start may run as another user of it.
		const others = process.env.CLOPEN_CONTAINER === '1' ? 0o007 : 0o077;
		const mode = statSync(path).mode & 0o7777;
		if ((mode & others) !== 0) chmodSync(path, mode & ~others);
	} catch (error) {
		// A mounted volume may belong to someone else; Clopen works regardless.
		debug.warn('database', `Could not close ${path} to other users:`, error);
	}
}

/**
 * Which Clopen is running, and which is on disk.
 *
 * The two differ once a newer version is installed over a server that keeps
 * running: by the update itself for the seconds before its restart, or for as
 * long as it takes when something else installed it (`bun add -g`, an older
 * `clopen update`). While they differ, code loaded on first use comes from the
 * new files — see shared/utils/module-skew.ts.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PACKAGE_JSON = join(import.meta.dir, '..', '..', 'package.json');

/** The version of the files on disk now — the latest install, not necessarily what this process runs. */
export function readVersionFromDisk(): string {
	try {
		return (JSON.parse(readFileSync(PACKAGE_JSON, 'utf-8')) as { version?: string }).version || '0.0.0';
	} catch {
		return '0.0.0';
	}
}

/** The version this process runs, read once at load: an install replaces the files, not the code in memory. */
export const RUNNING_VERSION = readVersionFromDisk();

/** The version on disk when it is not the one running, else null. */
export function installedOverRunning(): string | null {
	const disk = readVersionFromDisk();
	return disk !== RUNNING_VERSION && disk !== '0.0.0' ? disk : null;
}

/**
 * Empty a folder without removing the folder itself.
 *
 * Clopen's data folder is often a mount point — a Docker or Kubernetes
 * volume — which cannot be removed (EBUSY), so "delete all data" removes what
 * is inside it instead. `keep` names entries to leave in place (a running
 * server's own server.json and logs).
 */

import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

export async function emptyDirectory(dir: string, keep: string[] = []): Promise<void> {
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch {
		await mkdir(dir, { recursive: true });
		return;
	}
	await Promise.all(
		entries.filter((name) => !keep.includes(name)).map((name) => rm(join(dir, name), { recursive: true, force: true }))
	);
}

/**
 * Watching the free space of the disk Clopen keeps its data on.
 *
 * Nothing told anyone when the disk was running out: in one session the free
 * space of a laptop fell from 3.8 GB to 2.1 GB while Clopen kept writing
 * checkpoints, transcripts and screenshots, and the first sign was Storage
 * showing it when someone happened to open it. A full disk fails in ugly ways —
 * SQLite refusing writes, half-written files — so this checks every few minutes
 * and tells every open tab when the level changes.
 *
 * Levels are absolute rather than a share of the disk: 10 GB free on a 64 GB
 * VPS is plenty for a while, 10 GB on a 4 TB disk is the same 10 GB.
 */

import { getClopenDir } from '$backend/utils/paths';
import { ws } from '$backend/utils/ws';
import type { StorageDiskStatus } from '$shared/types/storage';
import { debug } from '$shared/utils/logger';
import fs from 'node:fs/promises';

export const LOW_DISK_BYTES = 10 * 1024 ** 3;
export const CRITICAL_DISK_BYTES = 2 * 1024 ** 3;
const CHECK_MS = 5 * 60_000;

let last: StorageDiskStatus | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

export function diskLevel(freeBytes: number, totalBytes: number): StorageDiskStatus['level'] {
	if (freeBytes < CRITICAL_DISK_BYTES) return 'critical';
	// A small disk is not "low" at 9 GB free when that is most of it.
	if (freeBytes < LOW_DISK_BYTES && freeBytes < totalBytes * 0.1) return 'low';
	return 'ok';
}

/** Read the disk now. Null where it cannot be read (an unreadable mount). */
export async function readDiskStatus(): Promise<StorageDiskStatus | null> {
	try {
		const stats = await fs.statfs(getClopenDir());
		const freeBytes = Number(stats.bavail) * Number(stats.bsize);
		const totalBytes = Number(stats.blocks) * Number(stats.bsize);
		return { freeBytes, totalBytes, level: diskLevel(freeBytes, totalBytes), checkedAt: new Date().toISOString() };
	} catch {
		return null;
	}
}

export function lastDiskStatus(): StorageDiskStatus | null {
	return last;
}

/** Check, and tell every tab when the level moved. */
export async function checkDiskSpace(): Promise<StorageDiskStatus | null> {
	const status = await readDiskStatus();
	if (!status) return last;
	const changed = !last || last.level !== status.level;
	last = status;
	if (changed) {
		if (status.level !== 'ok') debug.warn('storage', `Disk space is ${status.level}: ${Math.round(status.freeBytes / 1024 ** 2)} MB free`);
		try {
			ws.emit.global('storage:disk-status', status);
		} catch { /* no clients yet */ }
	}
	return status;
}

export function startDiskWatch(): void {
	if (timer) return;
	void checkDiskSpace();
	timer = setInterval(() => void checkDiskSpace().catch(() => {}), CHECK_MS);
	timer.unref?.();
}

export function stopDiskWatch(): void {
	if (!timer) return;
	clearInterval(timer);
	timer = null;
}

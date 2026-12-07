/**
 * Disk space guard — the only bound on how big a file Clopen writes.
 *
 * There used to be a "Maximum File Size" setting (500 MB by default) on every
 * write, upload and archive. It was there to stop other users of a shared
 * install from filling the disk; since Clopen has one owner it only stood
 * between that owner and their own files. What still needs guarding is the
 * disk itself: a write that would leave less than {@link DISK_RESERVE_BYTES}
 * free is refused, so an upload or a crafted archive cannot fill the machine.
 */

import { existsSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';

/** Kept free whatever is written, so the machine and Clopen stay usable. */
export const DISK_RESERVE_BYTES = 1024 * 1024 * 1024;

/** The nearest path that exists, so a file not created yet can be measured. */
function existingAncestor(path: string): string {
	let current = path;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return current;
}

/** Free bytes on the disk that holds `path`; null when it cannot be read. */
export function freeBytesAt(path: string): number | null {
	try {
		const stats = statfsSync(existingAncestor(path));
		return Number(stats.bavail) * Number(stats.bsize);
	} catch {
		return null;
	}
}

/** Bytes that can be written at `path` and still leave the reserve; null when unknown. */
export function writableBytesAt(path: string): number | null {
	const free = freeBytesAt(path);
	return free === null ? null : Math.max(0, free - DISK_RESERVE_BYTES);
}

function formatSize(bytes: number): string {
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
	if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
	return `${Math.ceil(bytes / 1024)} KB`;
}

/**
 * Throw when writing `bytes` at `path` would eat into the reserve. A disk
 * that cannot be measured is not a reason to refuse.
 */
export function ensureDiskSpace(path: string, bytes: number): void {
	if (bytes < 0) throw new Error('Invalid file size: size cannot be negative');
	const writable = writableBytesAt(path);
	if (writable === null || bytes <= writable) return;
	throw new Error(`Not enough disk space: this needs ${formatSize(bytes)} and only ${formatSize(writable)} can be used (${formatSize(DISK_RESERVE_BYTES)} is kept free).`);
}

/**
 * Disk usage of a path, measured the way a deletion would free it.
 *
 * Allocated blocks rather than apparent size where the platform reports them: a
 * sparse file (Chrome's caches, Xcode's compilation cache) occupies far less
 * than its length, and promising the length back would overstate every cleanup.
 * Windows reports no block count, so the size is the best figure there.
 *
 * A file with several hard links (bun and pnpm link `node_modules` on Linux) is
 * counted once per measurement, the way `du` counts it.
 *
 * What no measurement here can see is blocks SHARED between files: an APFS
 * clone or a btrfs/XFS reflink reports its full allocation, the same as the file
 * it was cloned from, although the two share most of it. A reflinked worktree
 * therefore measures as at most what it occupies, never less — and deleting it
 * frees only the blocks it no longer shares. Callers that delete such copies
 * report what the disk actually gained (`diskFreedBy`) instead of the sum.
 *
 * Everything is asynchronous and yields between directories, so measuring
 * forty gigabytes never holds the event loop the server answers on.
 */

import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join } from 'node:path';

export interface TreeSize {
	bytes: number;
	files: number;
}

export function allocatedBytes(stat: Stats): number {
	const blocks = (stat as Stats & { blocks?: number }).blocks;
	return typeof blocks === 'number' && blocks > 0 ? blocks * 512 : stat.size;
}

/**
 * True the first time a multiply-linked file is seen in `seen`, false after.
 * Files with a single link are always counted and never recorded.
 */
export function firstLink(stat: Stats, seen: Set<string>): boolean {
	if (stat.isDirectory() || stat.nlink <= 1) return true;
	const key = `${stat.dev}:${stat.ino}`;
	if (seen.has(key)) return false;
	seen.add(key);
	return true;
}

/** Size of a file or directory tree. Missing paths measure 0. Symlinks are not followed. */
export async function measurePath(target: string, signal?: AbortSignal): Promise<TreeSize> {
	let stat: Stats;
	try {
		stat = await fs.lstat(target);
	} catch {
		return { bytes: 0, files: 0 };
	}
	if (!stat.isDirectory()) return { bytes: allocatedBytes(stat), files: 1 };

	const seen = new Set<string>();

	const total: TreeSize = { bytes: allocatedBytes(stat), files: 0 };
	const stack: string[] = [target];
	while (stack.length > 0) {
		if (signal?.aborted) break;
		const dir = stack.pop()!;
		let entries: import('node:fs').Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		const stats = await Promise.all(entries.map(entry =>
			fs.lstat(join(dir, entry.name)).then(s => ({ entry, s }), () => null)
		));
		for (const item of stats) {
			if (!item) continue;
			if (!firstLink(item.s, seen)) continue;
			total.bytes += allocatedBytes(item.s);
			if (item.s.isDirectory()) stack.push(join(dir, item.entry.name));
			else total.files++;
		}
	}
	return total;
}

/** Sizes of each direct child of a directory, keyed by name. */
export async function measureChildren(dir: string, signal?: AbortSignal): Promise<Map<string, TreeSize>> {
	const sizes = new Map<string, TreeSize>();
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch {
		return sizes;
	}
	for (const name of names) {
		if (signal?.aborted) break;
		sizes.set(name, await measurePath(join(dir, name), signal));
	}
	return sizes;
}

/** Remove a path and report what it occupied. Never throws for a missing path. */
export async function removePath(target: string): Promise<number> {
	const { bytes } = await measurePath(target);
	await fs.rm(target, { recursive: true, force: true });
	return bytes;
}

/** Free bytes on the volume holding `path`, or null where it cannot be read. */
export async function volumeFreeBytes(path: string): Promise<number | null> {
	try {
		const stats = await fs.statfs(path);
		return Number(stats.bavail) * Number(stats.bsize);
	} catch {
		return null;
	}
}

/**
 * Run a deletion and report what the disk gained from it, never more than
 * `upTo` (what the deleted files measured). For copies that share blocks with
 * other files — reflinked worktrees — the sum of their sizes says nothing about
 * what deleting them returns; the volume's free space does. Falls back to
 * `upTo` where the volume cannot be read (Windows, or a statfs failure).
 *
 * Other writes on the same volume during `run` make the figure smaller, never
 * larger than `upTo`: an under-report is the honest direction to err in.
 */
export async function diskFreedBy<T>(path: string, upTo: number, run: () => Promise<T>): Promise<{ freedBytes: number; result: T }> {
	const before = await volumeFreeBytes(path);
	const result = await run();
	const after = await volumeFreeBytes(path);
	if (before === null || after === null) return { freedBytes: upTo, result };
	return { freedBytes: Math.max(0, Math.min(upTo, after - before)), result };
}

export async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.lstat(target);
		return true;
	} catch {
		return false;
	}
}

/** Let other work run. Used between units of a long synchronous loop. */
export function yieldToEventLoop(): Promise<void> {
	return new Promise(resolve => setImmediate(resolve));
}

/** A file's bytes, chunk by chunk, without holding the whole file in memory. */
export async function* readFileChunks(file: string): AsyncGenerator<Uint8Array> {
	const reader = Bun.file(file).stream().getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return;
			yield value;
		}
	} finally {
		// Also reached when the caller stops early; cancel closes the file.
		await reader.cancel().catch(() => {});
	}
}

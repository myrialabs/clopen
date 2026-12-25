import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MAX_DATABASE_BACKUP_BYTES } from '$shared/utils/database-backup-format';

const SHARE_DIRECTORY = '.database-backup-shares';
const SHARE_FILE_PATTERN = /^clopen-backup-[A-Za-z0-9-]+\.clopen-backup$/;
export const DATABASE_BACKUP_SHARE_RETENTION_MS = 45 * 60 * 1000;

export interface DatabaseBackupShareFile {
	filePath: string;
	fileName: string;
}

export function createDatabaseBackupShareFile(dataDir: string, bundle: Buffer): DatabaseBackupShareFile {
	if (bundle.byteLength > MAX_DATABASE_BACKUP_BYTES) throw new Error('Database backup exceeds the 512 MiB file limit.');
	const directory = join(dataDir, SHARE_DIRECTORY);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	chmodSync(directory, 0o700);

	const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
	const fileName = `clopen-backup-${timestamp}-${randomUUID().slice(0, 8)}.clopen-backup`;
	const filePath = join(directory, fileName);
	try {
		writeFileSync(filePath, bundle, { mode: 0o600, flag: 'wx' });
		return { filePath, fileName };
	} catch (error) {
		rmSync(filePath, { force: true });
		throw error;
	}
}

/** Delete only generated backup-share files, never caller-provided paths. */
export function removeDatabaseBackupShareFile(dataDir: string, filePath: string): boolean {
	const directory = resolve(dataDir, SHARE_DIRECTORY);
	const target = resolve(filePath);
	const relativePath = relative(directory, target);
	if (
		!relativePath || isAbsolute(relativePath) || relativePath.startsWith(`..${sep}`) ||
		basename(relativePath) !== relativePath || !SHARE_FILE_PATTERN.test(relativePath)
	) return false;

	rmSync(target, { force: true });
	return true;
}

/** Sweep orphaned share files after their five-minute expiry and drain window. */
export function sweepStaleDatabaseBackupShareFiles(
	dataDir: string,
	now = Date.now(),
	isReferenced: (filePath: string) => boolean = () => false
): number {
	const directory = join(dataDir, SHARE_DIRECTORY);
	if (!existsSync(directory)) return 0;
	let removed = 0;
	for (const entry of readdirSync(directory, { withFileTypes: true, encoding: 'utf8' }).filter((item) => item.isFile() && SHARE_FILE_PATTERN.test(item.name))) {
		const filePath = join(directory, entry.name);
		try {
			if (isReferenced(filePath)) continue;
			if (now - statSync(filePath).mtimeMs < DATABASE_BACKUP_SHARE_RETENTION_MS) continue;
			if (removeDatabaseBackupShareFile(dataDir, filePath)) removed += 1;
		} catch {
			// A concurrent revoke can remove this file while the sweep is reading it.
		}
	}
	return removed;
}

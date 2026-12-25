import { Database } from 'bun:sqlite';
import {
	chmodSync,
	existsSync,
	readdirSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const DATABASE_FILE = 'app.db';
const KEY_FILE = 'secret.key';
const READY_FILE = 'READY';
const PENDING_SOURCE_FILE = 'SOURCE';
const BACKUP_METADATA_FILE = 'backup.json';
const DATABASE_FILES = [DATABASE_FILE, KEY_FILE, `${DATABASE_FILE}-wal`, `${DATABASE_FILE}-shm`] as const;
// Keep persisted folder names stable so existing staged data and backups remain readable.
const BACKUP_PREFIX = '.pre-production-sync-';
const PENDING_FOLDER = '.production-sync-pending';

export type DatabaseBackupSource = 'production-clone' | 'production-sync' | 'backup-restore' | 'database-import';

export interface DatabaseBackup {
	id: string;
	createdAt: number;
	sizeBytes: number;
	source: DatabaseBackupSource;
}

export interface DatabaseSnapshot {
	database: Buffer;
	key: Buffer;
}

export function assertFileBasedMasterKey(): void {
	if (process.env.CLOPEN_MASTER_KEY?.trim()) {
		throw new Error('Unset CLOPEN_MASTER_KEY before replacing database data; it overrides the imported secret.key.');
	}
}

function assertKeyFile(key: Buffer): void {
	const decoded = Buffer.from(key.toString('utf8').trim(), 'base64');
	if (decoded.length !== 32) throw new Error('secret.key is invalid or not 32 bytes.');
}

function assertDatabaseFile(path: string): void {
	const db = new Database(path, { readonly: true });
	try {
		const result = db.query('PRAGMA quick_check').get() as Record<string, string> | null;
		if (!result || Object.values(result)[0] !== 'ok') throw new Error('SQLite database check failed.');
	} finally {
		db.close();
	}
}

/** Read a consistent SQLite snapshot and its matching file-based master key. */
export function readDatabaseSnapshot(sourceDir: string, sourceLabel = 'Production'): DatabaseSnapshot {
	const databasePath = join(sourceDir, DATABASE_FILE);
	const keyPath = join(sourceDir, KEY_FILE);
	const location = sourceLabel === 'Production'
		? 'in ~/.clopen'
		: sourceLabel === 'Database backup'
			? 'in the selected backup'
			: 'in the current Clopen data folder';
	if (!existsSync(databasePath)) throw new Error(`${sourceLabel} app.db was not found ${location}.`);
	if (!existsSync(keyPath)) throw new Error(`${sourceLabel} secret.key was not found ${location}.`);

	const source = new Database(databasePath, { readonly: true });
	const snapshotDir = mkdtempSync(join(tmpdir(), 'clopen-database-snapshot-'));
	const snapshotPath = join(snapshotDir, DATABASE_FILE);
	let database: Buffer;
	try {
		// VACUUM INTO reads the committed WAL state into one standalone file.
		// Bun's sqlite3_serialize omits committed pages still held in a WAL.
		source.query('VACUUM INTO ?').run(snapshotPath);
		chmodSync(snapshotPath, 0o600);
		assertDatabaseFile(snapshotPath);
		database = readFileSync(snapshotPath);
	} finally {
		source.close();
		rmSync(snapshotDir, { recursive: true, force: true });
	}

	const key = readFileSync(keyPath);
	assertKeyFile(key);
	return { database, key };
}

/** Stage a database snapshot for startup; never swaps a key under a running process. */
export function stageDatabaseSnapshot(
	targetDir: string,
	snapshot: DatabaseSnapshot,
	source: DatabaseBackupSource = 'production-clone'
): string {
	assertKeyFile(snapshot.key);
	mkdirSync(targetDir, { recursive: true });

	const pendingDir = join(targetDir, PENDING_FOLDER);
	if (existsSync(pendingDir)) {
		if (existsSync(join(pendingDir, READY_FILE))) throw new Error('A database change is already waiting for restart.');
		rmSync(pendingDir, { recursive: true, force: true });
	}

	mkdirSync(pendingDir, { mode: 0o700 });
	const stagedDatabasePath = join(pendingDir, DATABASE_FILE);
	try {
		writeFileSync(stagedDatabasePath, snapshot.database, { mode: 0o600, flag: 'wx' });
		assertDatabaseFile(stagedDatabasePath);
		writeFileSync(join(pendingDir, KEY_FILE), snapshot.key, { mode: 0o600, flag: 'wx' });
		writeFileSync(join(pendingDir, PENDING_SOURCE_FILE), source, { mode: 0o600, flag: 'wx' });
		writeFileSync(join(pendingDir, READY_FILE), 'ready', { mode: 0o600, flag: 'wx' });
		chmodSync(pendingDir, 0o700);
	} catch (error) {
		rmSync(pendingDir, { recursive: true, force: true });
		throw error;
	}

	return basename(pendingDir);
}

/** Apply a prepared snapshot before the database opens; return local backup name. */
export function applyStagedDatabaseSnapshot(targetDir: string): string | null {
	const pendingDir = join(targetDir, PENDING_FOLDER);
	if (!existsSync(pendingDir)) return null;
	if (!existsSync(join(pendingDir, READY_FILE))) {
		rmSync(pendingDir, { recursive: true, force: true });
		return null;
	}
	assertFileBasedMasterKey();

	const stagedDatabasePath = join(pendingDir, DATABASE_FILE);
	const stagedKeyPath = join(pendingDir, KEY_FILE);
	const source = stagedDatabaseSource(targetDir) ?? 'production-sync';
	assertDatabaseFile(stagedDatabasePath);
	assertKeyFile(readFileSync(stagedKeyPath));

	const backupDir = mkdtempSync(join(targetDir, BACKUP_PREFIX));
	const movedOriginals: string[] = [];
	const installedFiles: string[] = [];
	try {
		for (const name of DATABASE_FILES) {
			const currentPath = join(targetDir, name);
			if (!existsSync(currentPath)) continue;
			renameSync(currentPath, join(backupDir, name));
			movedOriginals.push(name);
		}

		renameSync(stagedDatabasePath, join(targetDir, DATABASE_FILE));
		installedFiles.push(DATABASE_FILE);
		renameSync(stagedKeyPath, join(targetDir, KEY_FILE));
		installedFiles.push(KEY_FILE);
		writeFileSync(join(backupDir, BACKUP_METADATA_FILE), JSON.stringify({ createdAt: Date.now(), source }), { mode: 0o600, flag: 'wx' });
		rmSync(pendingDir, { recursive: true, force: true });
		return basename(backupDir);
	} catch (error) {
		for (const name of installedFiles) rmSync(join(targetDir, name), { force: true });
		for (const name of movedOriginals.reverse()) renameSync(join(backupDir, name), join(targetDir, name));
		rmSync(pendingDir, { recursive: true, force: true });
		rmSync(backupDir, { recursive: true, force: true });
		throw error;
	}
}

/** Restore previous database files if startup rejects an applied snapshot. */
export function restorePreviousDatabaseFiles(targetDir: string, backupName: string): void {
	if (basename(backupName) !== backupName || !backupName.startsWith(BACKUP_PREFIX)) {
		throw new Error('Invalid database backup name.');
	}
	const backupDir = join(targetDir, backupName);
	if (!existsSync(backupDir)) throw new Error('Database backup was not found.');

	for (const name of DATABASE_FILES) rmSync(join(targetDir, name), { force: true });
	for (const name of DATABASE_FILES) {
		const backupPath = join(backupDir, name);
		if (existsSync(backupPath)) renameSync(backupPath, join(targetDir, name));
	}
	rmSync(backupDir, { recursive: true, force: true });
}

/** List complete database backups, newest first. */
export function listDatabaseBackups(targetDir: string): DatabaseBackup[] {
	if (!existsSync(targetDir)) return [];
	return readdirSync(targetDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name.startsWith(BACKUP_PREFIX))
		.flatMap((entry): DatabaseBackup[] => {
			const backupDir = join(targetDir, entry.name);
			const databasePath = join(backupDir, DATABASE_FILE);
			const keyPath = join(backupDir, KEY_FILE);
			if (!existsSync(databasePath) || !existsSync(keyPath)) return [];

			let createdAt = statSync(backupDir).mtimeMs;
			// production-sync remains a read alias for backups written before Clone naming.
			let source: DatabaseBackupSource = 'production-sync';
			try {
				const metadata = JSON.parse(readFileSync(join(backupDir, BACKUP_METADATA_FILE), 'utf8')) as {
					createdAt?: unknown;
					source?: unknown;
				};
				if (typeof metadata.createdAt === 'number' && Number.isFinite(metadata.createdAt)) createdAt = metadata.createdAt;
				if (metadata.source === 'production-clone' || metadata.source === 'production-sync' || metadata.source === 'backup-restore' || metadata.source === 'database-import') {
					source = metadata.source;
				}
			} catch {
				// Existing backups created before source metadata are production-sync backups.
			}

			const sizeBytes = DATABASE_FILES.reduce((total, file) => {
				const path = join(backupDir, file);
				return total + (existsSync(path) ? statSync(path).size : 0);
			}, 0);
			return [{ id: entry.name, createdAt, sizeBytes, source }];
		})
		.sort((left, right) => right.createdAt - left.createdAt);
}

/** Create a standalone snapshot from one listed backup for safe restart-time restore. */
export function readDatabaseBackupSnapshot(targetDir: string, backupId: string): DatabaseSnapshot {
	if (basename(backupId) !== backupId || !backupId.startsWith(BACKUP_PREFIX)) {
		throw new Error('Invalid database backup id.');
	}
	if (!listDatabaseBackups(targetDir).some((backup) => backup.id === backupId)) {
		throw new Error('Database backup was not found.');
	}
	return readDatabaseSnapshot(join(targetDir, backupId), 'Database backup');
}

export function hasStagedDatabaseSnapshot(targetDir: string): boolean {
	return existsSync(join(targetDir, PENDING_FOLDER, READY_FILE));
}

export function stagedDatabaseSource(targetDir: string): DatabaseBackupSource | null {
	const pendingDir = join(targetDir, PENDING_FOLDER);
	if (!existsSync(join(pendingDir, READY_FILE))) return null;
	const path = join(pendingDir, PENDING_SOURCE_FILE);
	const sourceText = existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
	return sourceText === 'backup-restore' || sourceText === 'database-import' || sourceText === 'production-clone' || sourceText === 'production-sync'
		? sourceText
		: 'production-sync';
}

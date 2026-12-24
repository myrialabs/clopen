import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import {
	DATABASE_BACKUP_FORMAT,
	DATABASE_BACKUP_MAGIC,
	DATABASE_BACKUP_VERSION,
	MAX_DATABASE_BACKUP_BYTES,
	parseDatabaseBackupManifest,
	type DatabaseBackupManifest
} from '$shared/utils/database-backup-format';
import { assertFileBasedMasterKey, readDatabaseSnapshot, type DatabaseSnapshot } from './database-snapshots';

export { MAX_DATABASE_BACKUP_BYTES } from '$shared/utils/database-backup-format';

function sha256(value: Buffer): string {
	return createHash('sha256').update(value).digest('hex');
}

function validKeyFile(key: Buffer): boolean {
	return Buffer.from(key.toString('utf8').trim(), 'base64').length === 32;
}

function validateDatabase(database: Buffer): void {
	if (database.length < 100 || database.length > MAX_DATABASE_BACKUP_BYTES) throw new Error('Database backup size is invalid.');
	const directory = mkdtempSync(join(tmpdir(), 'clopen-backup-check-'));
	const path = join(directory, 'app.db');
	try {
		writeFileSync(path, database, { mode: 0o600, flag: 'wx' });
		const db = new Database(path, { readonly: true });
		try {
			const result = db.query('PRAGMA quick_check').get() as Record<string, string> | null;
			if (!result || Object.values(result)[0] !== 'ok') throw new Error('Database backup failed its SQLite integrity check.');
		} finally {
			db.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/** One-file backup containing a consistent SQLite snapshot and its matching key. */
export function encodeDatabaseBackup(snapshot: DatabaseSnapshot, createdAt = new Date().toISOString()): Buffer {
	if (!validKeyFile(snapshot.key)) throw new Error('Backup secret.key is invalid.');
	validateDatabase(snapshot.database);
	const manifest: DatabaseBackupManifest = {
		format: DATABASE_BACKUP_FORMAT,
		version: DATABASE_BACKUP_VERSION,
		createdAt,
		databaseBytes: snapshot.database.length,
		keyBytes: snapshot.key.length,
		databaseSha256: sha256(snapshot.database),
		keySha256: sha256(snapshot.key)
	};
	const header = Buffer.from(JSON.stringify(manifest), 'utf8');
	const magic = Buffer.from(DATABASE_BACKUP_MAGIC, 'ascii');
	const totalBytes = magic.length + 4 + header.length + snapshot.database.length + snapshot.key.length;
	if (totalBytes > MAX_DATABASE_BACKUP_BYTES) throw new Error('Database backup exceeds the 512 MiB file limit.');
	const length = Buffer.alloc(4);
	length.writeUInt32BE(header.length, 0);
	return Buffer.concat([magic, length, header, snapshot.database, snapshot.key], totalBytes);
}

export function decodeDatabaseBackup(bundle: Buffer): DatabaseSnapshot {
	const { manifest, payloadStart } = parseDatabaseBackupManifest(bundle, bundle.length);
	const payloadEnd = payloadStart + manifest.databaseBytes + manifest.keyBytes;
	const database = bundle.subarray(payloadStart, payloadStart + manifest.databaseBytes);
	const key = bundle.subarray(payloadStart + manifest.databaseBytes, payloadEnd);
	if (sha256(database) !== manifest.databaseSha256 || sha256(key) !== manifest.keySha256) throw new Error('Database backup checksum does not match.');
	if (!validKeyFile(key)) throw new Error('Backup secret.key is invalid.');
	validateDatabase(database);
	return { database: Buffer.from(database), key: Buffer.from(key) };
}

export function exportCurrentDatabaseBundle(dataDir: string): Buffer {
	assertFileBasedMasterKey();
	return encodeDatabaseBackup(readDatabaseSnapshot(dataDir, 'Current Clopen'));
}

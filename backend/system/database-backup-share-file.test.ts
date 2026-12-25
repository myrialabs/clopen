import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getClopenDir } from '$backend/utils/paths';
import {
	createDatabaseBackupShareFile,
	DATABASE_BACKUP_SHARE_RETENTION_MS,
	removeDatabaseBackupShareFile,
	sweepStaleDatabaseBackupShareFiles
} from './database-backup-share-file';
import { decodeDatabaseBackup, encodeDatabaseBackup } from './database-backup-bundle';

let testDir = '';

afterEach(() => {
	if (testDir) rmSync(testDir, { recursive: true, force: true });
	testDir = '';
});

function makeBundle(): Buffer {
	const db = new Database(':memory:');
	db.exec('CREATE TABLE sample (value TEXT NOT NULL)');
	db.query('INSERT INTO sample (value) VALUES (?)').run('share backup row');
	const database = db.serialize();
	db.close();
	const key = Buffer.from(Buffer.alloc(32, 0x45).toString('base64'));
	return encodeDatabaseBackup({ database, key });
}

describe('database backup share files', () => {
	test('writes a private backup and removes only generated share files', () => {
		mkdirSync(getClopenDir(), { recursive: true });
		testDir = mkdtempSync(join(getClopenDir(), 'database-share-file-test-'));
		const shared = createDatabaseBackupShareFile(testDir, makeBundle());
		expect(statSync(shared.filePath).mode & 0o777).toBe(0o600);
		const decoded = decodeDatabaseBackup(readFileSync(shared.filePath));
		const restored = Database.deserialize(decoded.database, { readonly: true, strict: true });
		try {
			expect(restored.query('SELECT value FROM sample').get()).toEqual({ value: 'share backup row' });
		} finally {
			restored.close();
		}

		const unrelated = join(testDir, 'unrelated.clopen-backup');
		writeFileSync(unrelated, 'keep');
		expect(removeDatabaseBackupShareFile(testDir, unrelated)).toBe(false);
		expect(existsSync(unrelated)).toBe(true);
		expect(removeDatabaseBackupShareFile(testDir, shared.filePath)).toBe(true);
		expect(existsSync(shared.filePath)).toBe(false);
	});

	test('sweeps orphaned generated backups after the share retention window', () => {
		mkdirSync(getClopenDir(), { recursive: true });
		testDir = mkdtempSync(join(getClopenDir(), 'database-share-file-test-'));
		const shared = createDatabaseBackupShareFile(testDir, makeBundle());
		expect(sweepStaleDatabaseBackupShareFiles(testDir, Date.now() + DATABASE_BACKUP_SHARE_RETENTION_MS + 1)).toBe(1);
		expect(existsSync(shared.filePath)).toBe(false);
	});

	test('keeps old generated files while a live share still references them', () => {
		mkdirSync(getClopenDir(), { recursive: true });
		testDir = mkdtempSync(join(getClopenDir(), 'database-share-file-test-'));
		const shared = createDatabaseBackupShareFile(testDir, makeBundle());
		const future = Date.now() + DATABASE_BACKUP_SHARE_RETENTION_MS + 1;
		expect(sweepStaleDatabaseBackupShareFiles(testDir, future, (filePath) => filePath === shared.filePath)).toBe(0);
		expect(existsSync(shared.filePath)).toBe(true);
	});
});

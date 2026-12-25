import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getClopenDir } from '$backend/utils/paths';
import {
	applyStagedDatabaseSnapshot,
	hasStagedDatabaseSnapshot,
	listDatabaseBackups,
	readDatabaseBackupSnapshot,
	readDatabaseSnapshot,
	restorePreviousDatabaseFiles,
	stageDatabaseSnapshot
} from './database-snapshots';

let testDir = '';

function makeDataDir(name: string): string {
	const path = join(testDir, name);
	mkdirSync(path, { recursive: true });
	return path;
}

function writeDatabase(path: string, value: string): void {
	const db = new Database(join(path, 'app.db'));
	try {
		db.exec('CREATE TABLE sample (value TEXT NOT NULL)');
		db.query('INSERT INTO sample (value) VALUES (?)').run(value);
	} finally {
		db.close();
	}
}

function writeKey(path: string, fill: number): Buffer {
	const contents = Buffer.alloc(32, fill).toString('base64');
	writeFileSync(join(path, 'secret.key'), contents, { mode: 0o600 });
	return Buffer.from(contents);
}

afterEach(() => {
	if (testDir) rmSync(testDir, { recursive: true, force: true });
	testDir = '';
});

describe('database snapshots', () => {
	test('captures SQLite data and matching key from source files', () => {
		mkdirSync(getClopenDir(), { recursive: true });
		testDir = mkdtempSync(join(getClopenDir(), 'database-snapshot-test-'));
		const productionDir = makeDataDir('production');
		writeDatabase(productionDir, 'production row');
		const key = writeKey(productionDir, 7);

		const snapshot = readDatabaseSnapshot(productionDir);
		const db = Database.deserialize(snapshot.database, { readonly: true, strict: true });
		try {
			expect(db.query('SELECT value FROM sample').get()).toEqual({ value: 'production row' });
		} finally {
			db.close();
		}
		expect(snapshot.key).toEqual(key);
	});

	test('includes committed WAL data while production remains open', () => {
		mkdirSync(getClopenDir(), { recursive: true });
		testDir = mkdtempSync(join(getClopenDir(), 'database-snapshot-test-'));
		const productionDir = makeDataDir('production');
		const source = new Database(join(productionDir, 'app.db'));
		source.exec('PRAGMA journal_mode = WAL');
		source.exec('CREATE TABLE sample (value TEXT NOT NULL)');
		source.query('INSERT INTO sample (value) VALUES (?)').run('committed WAL row');
		writeKey(productionDir, 5);

		const snapshot = readDatabaseSnapshot(productionDir);
		const db = Database.deserialize(snapshot.database, { readonly: true, strict: true });
		try {
			expect(db.query('SELECT value FROM sample').get()).toEqual({ value: 'committed WAL row' });
		} finally {
			db.close();
			source.close();
		}
	});

	test('applies a staged clone and keeps current dev files in a backup', () => {
		mkdirSync(getClopenDir(), { recursive: true });
		testDir = mkdtempSync(join(getClopenDir(), 'database-snapshot-test-'));
		const productionDir = makeDataDir('production');
		const developmentDir = makeDataDir('development');
		writeDatabase(productionDir, 'production row');
		const key = writeKey(productionDir, 9);
		writeDatabase(developmentDir, 'development row');
		writeKey(developmentDir, 3);
		writeFileSync(join(developmentDir, 'app.db-wal'), 'dev wal');
		writeFileSync(join(developmentDir, 'app.db-shm'), 'dev shm');

		const snapshot = readDatabaseSnapshot(productionDir);
		stageDatabaseSnapshot(developmentDir, snapshot);
		expect(hasStagedDatabaseSnapshot(developmentDir)).toBe(true);

		const backupName = applyStagedDatabaseSnapshot(developmentDir);
		expect(backupName).toBeTruthy();
		expect(hasStagedDatabaseSnapshot(developmentDir)).toBe(false);
		expect(existsSync(join(developmentDir, 'app.db-wal'))).toBe(false);
		expect(existsSync(join(developmentDir, 'app.db-shm'))).toBe(false);
		expect(readFileSync(join(developmentDir, 'secret.key'), 'utf8')).toBe(key.toString('utf8'));
		expect(readFileSync(join(developmentDir, backupName!, 'app.db-wal'), 'utf8')).toBe('dev wal');
		expect(readFileSync(join(developmentDir, backupName!, 'app.db-shm'), 'utf8')).toBe('dev shm');

		const current = new Database(join(developmentDir, 'app.db'), { readonly: true });
		const backup = new Database(join(developmentDir, backupName!, 'app.db'), { readonly: true });
		try {
			expect(current.query('SELECT value FROM sample').get()).toEqual({ value: 'production row' });
			expect(backup.query('SELECT value FROM sample').get()).toEqual({ value: 'development row' });
		} finally {
			current.close();
			backup.close();
		}
		expect(readFileSync(join(developmentDir, backupName!, 'secret.key'))).not.toEqual(key);
	});

	test('refuses an invalid key without staging a database change', () => {
		mkdirSync(getClopenDir(), { recursive: true });
		testDir = mkdtempSync(join(getClopenDir(), 'database-snapshot-test-'));
		const productionDir = makeDataDir('production');
		const developmentDir = makeDataDir('development');
		writeDatabase(productionDir, 'production row');
		writeFileSync(join(productionDir, 'secret.key'), 'invalid');

		expect(() => readDatabaseSnapshot(productionDir)).toThrow('secret.key');
		expect(hasStagedDatabaseSnapshot(developmentDir)).toBe(false);
	});

	test('restores the prior database and key after a failed startup', () => {
		mkdirSync(getClopenDir(), { recursive: true });
		testDir = mkdtempSync(join(getClopenDir(), 'database-snapshot-test-'));
		const productionDir = makeDataDir('production');
		const developmentDir = makeDataDir('development');
		writeDatabase(productionDir, 'production row');
		writeKey(productionDir, 8);
		writeDatabase(developmentDir, 'development row');
		const oldKey = writeKey(developmentDir, 4);

		stageDatabaseSnapshot(developmentDir, readDatabaseSnapshot(productionDir));
		const backupName = applyStagedDatabaseSnapshot(developmentDir);
		expect(backupName).toBeTruthy();
		restorePreviousDatabaseFiles(developmentDir, backupName!);

		const restored = new Database(join(developmentDir, 'app.db'), { readonly: true });
		try {
			expect(restored.query('SELECT value FROM sample').get()).toEqual({ value: 'development row' });
		} finally {
			restored.close();
		}
		expect(readFileSync(join(developmentDir, 'secret.key'), 'utf8')).toBe(oldKey.toString('utf8'));
	});

	test('lists database backups and stages their restore without deleting them', () => {
		mkdirSync(getClopenDir(), { recursive: true });
		testDir = mkdtempSync(join(getClopenDir(), 'database-snapshot-test-'));
		const productionDir = makeDataDir('production');
		const developmentDir = makeDataDir('development');
		writeDatabase(productionDir, 'production row');
		writeKey(productionDir, 2);
		writeDatabase(developmentDir, 'development row');
		writeKey(developmentDir, 6);

		stageDatabaseSnapshot(developmentDir, readDatabaseSnapshot(productionDir));
		const productionCloneBackup = applyStagedDatabaseSnapshot(developmentDir);
		expect(productionCloneBackup).toBeTruthy();
		const firstList = listDatabaseBackups(developmentDir);
		expect(firstList).toHaveLength(1);
		expect(firstList[0].source).toBe('production-clone');
		writeFileSync(join(developmentDir, productionCloneBackup!, 'backup.json'), JSON.stringify({ createdAt: firstList[0].createdAt, source: 'production-sync' }));
		expect(listDatabaseBackups(developmentDir)[0].source).toBe('production-sync');

		const snapshot = readDatabaseBackupSnapshot(developmentDir, productionCloneBackup!);
		stageDatabaseSnapshot(developmentDir, snapshot, 'backup-restore');
		const beforeRestoreBackup = applyStagedDatabaseSnapshot(developmentDir);
		expect(beforeRestoreBackup).toBeTruthy();

		const restored = new Database(join(developmentDir, 'app.db'), { readonly: true });
		try {
			expect(restored.query('SELECT value FROM sample').get()).toEqual({ value: 'development row' });
		} finally {
			restored.close();
		}
		expect(listDatabaseBackups(developmentDir).map((backup) => backup.source)).toContain('backup-restore');
		expect(existsSync(join(developmentDir, productionCloneBackup!, 'app.db'))).toBe(true);

		stageDatabaseSnapshot(developmentDir, readDatabaseSnapshot(productionDir), 'database-import');
		const beforeDatabaseImport = applyStagedDatabaseSnapshot(developmentDir);
		expect(beforeDatabaseImport).toBeTruthy();
		expect(listDatabaseBackups(developmentDir).map((backup) => backup.source)).toContain('database-import');
	});
});

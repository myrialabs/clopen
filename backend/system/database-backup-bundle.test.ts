import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { DATABASE_BACKUP_MAGIC, parseDatabaseBackupManifest } from '$shared/utils/database-backup-format';
import { decodeDatabaseBackup, encodeDatabaseBackup } from './database-backup-bundle';

describe('Clopen database backup bundle', () => {
	test('round-trips a standalone SQLite snapshot and file key', () => {
		const db = new Database(':memory:');
		db.exec('CREATE TABLE sample (value TEXT NOT NULL)');
		db.query('INSERT INTO sample (value) VALUES (?)').run('portable row');
		const database = db.serialize();
		db.close();
		const key = Buffer.from(Buffer.alloc(32, 0x34).toString('base64') + '\n');

		const bundle = encodeDatabaseBackup({ database, key }, '2026-12-23T00:00:00.000Z');
		const magicLength = Buffer.byteLength(DATABASE_BACKUP_MAGIC, 'ascii');
		const headerEnd = magicLength + 4 + bundle.readUInt32BE(magicLength);
		const preview = parseDatabaseBackupManifest(bundle.subarray(0, headerEnd), bundle.length);
		expect(preview.manifest.createdAt).toBe('2026-12-23T00:00:00.000Z');
		expect(preview.manifest.databaseBytes).toBe(database.length);
		expect(preview.payloadStart).toBe(headerEnd);
		const decoded = decodeDatabaseBackup(bundle);
		const restored = Database.deserialize(decoded.database, { readonly: true, strict: true });
		try {
			expect(restored.query('SELECT value FROM sample').get()).toEqual({ value: 'portable row' });
		} finally {
			restored.close();
		}
		expect(decoded.key.toString('utf8')).toBe(key.toString('utf8'));
	});

	test('rejects damaged bytes and invalid bundle headers', () => {
		const db = new Database(':memory:');
		db.exec('CREATE TABLE sample (value TEXT)');
		const database = db.serialize();
		db.close();
		const key = Buffer.from(Buffer.alloc(32, 0x35).toString('base64'));
		const bundle = encodeDatabaseBackup({ database, key });
		const damaged = Buffer.from(bundle);
		damaged[damaged.length - 1] ^= 1;

		expect(() => decodeDatabaseBackup(damaged)).toThrow('checksum');
		expect(() => decodeDatabaseBackup(Buffer.from('not a Clopen backup'))).toThrow('not a Clopen database backup');
		const magicLength = Buffer.byteLength(DATABASE_BACKUP_MAGIC, 'ascii');
		const headerLength = bundle.readUInt32BE(magicLength);
		const headerEnd = magicLength + 4 + headerLength;
		expect(() => parseDatabaseBackupManifest(bundle.subarray(0, headerEnd), bundle.length + 1)).toThrow('incomplete or contains extra data');
	});
});

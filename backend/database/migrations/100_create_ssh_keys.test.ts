import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { up } from './100_create_ssh_keys';

const PUBLIC = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBqer68ZmSgEtpAvxLWcM/vvQ/CNWjPM/Gd7aU4ingV0 ada@example.com (clopen)';

/** Only the columns the migration reads and alters. */
function freshDb(): Database {
	const db = new Database(':memory:');
	db.exec('PRAGMA foreign_keys = ON');
	db.exec(`CREATE TABLE git_identities (
		id TEXT PRIMARY KEY, label TEXT NOT NULL, auth_method TEXT NOT NULL,
		ssh_private_key TEXT, ssh_public_key TEXT, ssh_passphrase TEXT
	)`);
	db.exec(`CREATE TABLE ssh_connections (id TEXT PRIMARY KEY, name TEXT NOT NULL, auth_method TEXT NOT NULL)`);
	return db;
}

describe('migration 100', () => {
	test('moves a git account key into the store and clears the old copy', () => {
		const db = freshDb();
		db.prepare(
			`INSERT INTO git_identities VALUES ('i1', 'Work', 'ssh-key', 'sealed-private', ?, 'sealed-pass')`
		).run(PUBLIC);
		db.prepare(`INSERT INTO git_identities VALUES ('i2', 'Plain', 'none', NULL, NULL, NULL)`).run();
		up(db as unknown as DatabaseConnection);

		const key = db.prepare('SELECT * FROM ssh_keys').get() as Record<string, string | number>;
		expect(key.label).toBe('Work');
		expect(key.private_key).toBe('sealed-private');
		expect(key.passphrase).toBe('sealed-pass');
		expect(key.key_type).toBe('ssh-ed25519');
		expect(key.fingerprint_sha256).toBe('SHA256:/EHWk4nvwDe7SQjDnPOhJmc1AsP/npR35xUv0UhxDG8');
		expect(key.source).toBe('generated');

		const moved = db.prepare(`SELECT * FROM git_identities WHERE id = 'i1'`).get() as Record<string, string | null>;
		expect(moved.ssh_key_id).toBe(key.id as string);
		expect(moved.ssh_private_key).toBeNull();
		expect(moved.ssh_passphrase).toBeNull();

		const plain = db.prepare(`SELECT ssh_key_id FROM git_identities WHERE id = 'i2'`).get() as { ssh_key_id: string | null };
		expect(plain.ssh_key_id).toBeNull();
		expect((db.prepare('SELECT COUNT(*) AS n FROM ssh_keys').get() as { n: number }).n).toBe(1);
		db.close();
	});

	test('a key without its public half still moves, ready to be filled in later', () => {
		const db = freshDb();
		db.prepare(`INSERT INTO git_identities VALUES ('i1', 'Work', 'ssh-key', 'sealed-private', NULL, NULL)`).run();
		up(db as unknown as DatabaseConnection);
		const key = db.prepare('SELECT key_type, public_key, source FROM ssh_keys').get() as Record<string, string>;
		expect(key).toEqual({ key_type: 'unknown', public_key: '', source: 'imported' });
		db.close();
	});

	test('deleting a key unlinks the accounts and hosts that used it', () => {
		const db = freshDb();
		db.prepare(`INSERT INTO git_identities VALUES ('i1', 'Work', 'ssh-key', 'sealed-private', ?, NULL)`).run(PUBLIC);
		up(db as unknown as DatabaseConnection);
		const { id } = db.prepare('SELECT id FROM ssh_keys').get() as { id: string };
		db.prepare(`INSERT INTO ssh_connections (id, name, auth_method, ssh_key_id) VALUES ('c1', 'Box', 'key', ?)`).run(id);
		db.prepare('DELETE FROM ssh_keys WHERE id = ?').run(id);
		expect((db.prepare(`SELECT ssh_key_id FROM git_identities`).get() as { ssh_key_id: null }).ssh_key_id).toBeNull();
		expect((db.prepare(`SELECT ssh_key_id FROM ssh_connections`).get() as { ssh_key_id: null }).ssh_key_id).toBeNull();
		db.close();
	});
});

import { randomUUID } from 'node:crypto';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';
import { md5Fingerprint, parsePublicKeyLine, sha256Fingerprint } from '$backend/ssh-keys/format';

export const description = 'One shared SSH key store for git accounts, SSH hosts and the Clopen agent';

/**
 * Until now a key lived inside whatever used it: a git identity had its own
 * key columns and an SSH host had its own pasted key. `ssh_keys` holds them in
 * one place so a key is generated once and reused everywhere.
 *
 * - `git_identities.ssh_key_id` replaces the identity's own key columns, and
 *   `signing_key_id` names the key commits are signed with (NULL = unsigned).
 * - `ssh_connections.ssh_key_id` is used with `auth_method = 'key'`: the
 *   CHECK on that column predates the store, and rebuilding the table would
 *   cascade through forwards and db-client tunnels, so "use a stored key" is
 *   `key` plus a key id rather than a new auth method value.
 *
 * Existing identity keys move into the store. Sealed values are copied as they
 * are — the envelope is not bound to its table — and the old columns are
 * cleared so the key exists exactly once.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating ssh_keys...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS ssh_keys (
			id                 TEXT PRIMARY KEY,
			label              TEXT NOT NULL UNIQUE,
			key_type           TEXT NOT NULL,
			public_key         TEXT NOT NULL DEFAULT '',
			private_key        TEXT NOT NULL,
			passphrase         TEXT,
			comment            TEXT NOT NULL DEFAULT '',
			fingerprint_sha256 TEXT NOT NULL DEFAULT '',
			fingerprint_md5    TEXT NOT NULL DEFAULT '',
			source             TEXT NOT NULL DEFAULT 'imported'
			                   CHECK (source IN ('generated','imported')),
			agent_enabled      INTEGER NOT NULL DEFAULT 1,
			exported_path      TEXT,
			created_at         TEXT NOT NULL,
			updated_at         TEXT NOT NULL,
			last_used_at       TEXT
		)
	`);

	db.exec('ALTER TABLE git_identities ADD COLUMN ssh_key_id TEXT REFERENCES ssh_keys(id) ON DELETE SET NULL');
	db.exec('ALTER TABLE git_identities ADD COLUMN signing_key_id TEXT REFERENCES ssh_keys(id) ON DELETE SET NULL');
	db.exec('ALTER TABLE ssh_connections ADD COLUMN ssh_key_id TEXT REFERENCES ssh_keys(id) ON DELETE SET NULL');

	const rows = db
		.prepare(
			`SELECT id, label, ssh_private_key, ssh_public_key, ssh_passphrase
			 FROM git_identities WHERE ssh_private_key IS NOT NULL AND ssh_private_key != ''`
		)
		.all() as Array<{
		id: string;
		label: string;
		ssh_private_key: string;
		ssh_public_key: string | null;
		ssh_passphrase: string | null;
	}>;

	const taken = new Set(
		(db.prepare('SELECT label FROM ssh_keys').all() as Array<{ label: string }>).map((row) => row.label)
	);
	const now = new Date().toISOString();

	for (const row of rows) {
		let label = row.label;
		for (let n = 2; taken.has(label); n++) label = `${row.label} (${n})`;
		taken.add(label);

		const parsed = row.ssh_public_key ? parsePublicKeyLine(row.ssh_public_key) : null;
		const keyId = randomUUID();
		db.prepare(
			`INSERT INTO ssh_keys (
				id, label, key_type, public_key, private_key, passphrase, comment,
				fingerprint_sha256, fingerprint_md5, source, agent_enabled, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
		).run(
			keyId,
			label,
			parsed?.type ?? 'unknown',
			parsed ? `${parsed.type} ${parsed.blob}${parsed.comment ? ` ${parsed.comment}` : ''}` : '',
			row.ssh_private_key,
			row.ssh_passphrase,
			parsed?.comment ?? '',
			parsed ? sha256Fingerprint(parsed.blob) : '',
			parsed ? md5Fingerprint(parsed.blob) : '',
			parsed?.comment.endsWith('(clopen)') ? 'generated' : 'imported',
			now,
			now
		);
		db.prepare(
			`UPDATE git_identities
			 SET ssh_key_id = ?, ssh_private_key = NULL, ssh_passphrase = NULL, ssh_public_key = NULL
			 WHERE id = ?`
		).run(keyId, row.id);
	}

	debug.log('migration', `ssh_keys created; moved ${rows.length} git account key(s) into it`);
};

export const down = (db: DatabaseConnection): void => {
	// SQLite cannot DROP a column that carries a foreign key, so the three id
	// columns stay (NULL) and only the store goes. Keys moved out of
	// git_identities are not moved back.
	db.exec('UPDATE ssh_connections SET ssh_key_id = NULL');
	db.exec('UPDATE git_identities SET ssh_key_id = NULL, signing_key_id = NULL');
	db.exec('DROP TABLE IF EXISTS ssh_keys');
};

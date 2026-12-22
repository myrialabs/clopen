/**
 * SSH key store rows. `private_key` and `passphrase` are sealed here and opened
 * on read, like every other secret column (see `crypto/secret-columns.ts`).
 */

import { getDatabase } from '../index';
import { openRow, openRows, sealFor } from '../crypto/secret-columns';
import type { SshKeySource } from '$shared/types/ssh-keys';

const TABLE = 'ssh_keys';

export interface SshKeyRow {
	id: string;
	label: string;
	key_type: string;
	public_key: string;
	private_key: string;
	passphrase: string | null;
	comment: string;
	fingerprint_sha256: string;
	fingerprint_md5: string;
	source: SshKeySource;
	agent_enabled: number;
	exported_path: string | null;
	created_at: string;
	updated_at: string;
	last_used_at: string | null;
}

export interface SshKeyWrite {
	label: string;
	keyType: string;
	publicKey: string;
	privateKey: string;
	passphrase: string | null;
	comment: string;
	fingerprintSha256: string;
	fingerprintMd5: string;
	source: SshKeySource;
}

export const sshKeyQueries = {
	list(): SshKeyRow[] {
		const rows = getDatabase().prepare(`SELECT * FROM ${TABLE} ORDER BY created_at`).all() as SshKeyRow[];
		return openRows(TABLE, rows);
	},

	getById(id: string): SshKeyRow | null {
		const row = getDatabase().prepare(`SELECT * FROM ${TABLE} WHERE id = ?`).get(id) as SshKeyRow | undefined;
		return row ? openRow(TABLE, row) : null;
	},

	labelTaken(label: string, exceptId?: string): boolean {
		return !!getDatabase()
			.prepare(`SELECT id FROM ${TABLE} WHERE label = ? AND id IS NOT ?`)
			.get(label, exceptId ?? null);
	},

	create(id: string, input: SshKeyWrite): SshKeyRow {
		const now = new Date().toISOString();
		getDatabase()
			.prepare(
				`INSERT INTO ${TABLE} (
					id, label, key_type, public_key, private_key, passphrase, comment,
					fingerprint_sha256, fingerprint_md5, source, agent_enabled, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
			)
			.run(
				id,
				input.label,
				input.keyType,
				input.publicKey,
				sealFor(TABLE, 'private_key', input.privateKey),
				sealFor(TABLE, 'passphrase', input.passphrase),
				input.comment,
				input.fingerprintSha256,
				input.fingerprintMd5,
				input.source,
				now,
				now
			);
		return this.getById(id)!;
	},

	update(id: string, patch: { label?: string; agentEnabled?: boolean; exportedPath?: string | null }): SshKeyRow | null {
		const sets: string[] = [];
		const params: unknown[] = [];
		if (patch.label !== undefined) {
			sets.push('label = ?');
			params.push(patch.label);
		}
		if (patch.agentEnabled !== undefined) {
			sets.push('agent_enabled = ?');
			params.push(patch.agentEnabled ? 1 : 0);
		}
		if (patch.exportedPath !== undefined) {
			sets.push('exported_path = ?');
			params.push(patch.exportedPath);
		}
		sets.push('updated_at = ?');
		params.push(new Date().toISOString(), id);
		getDatabase().prepare(`UPDATE ${TABLE} SET ${sets.join(', ')} WHERE id = ?`).run(...(params as never[]));
		return this.getById(id);
	},

	/** Fill in what an older row lacks (a key moved in without its public half). */
	setPublicParts(id: string, parts: { keyType: string; publicKey: string; comment: string; fingerprintSha256: string; fingerprintMd5: string }): void {
		getDatabase()
			.prepare(
				`UPDATE ${TABLE} SET key_type = ?, public_key = ?, comment = ?, fingerprint_sha256 = ?, fingerprint_md5 = ? WHERE id = ?`
			)
			.run(parts.keyType, parts.publicKey, parts.comment, parts.fingerprintSha256, parts.fingerprintMd5, id);
	},

	markUsed(id: string): void {
		getDatabase().prepare(`UPDATE ${TABLE} SET last_used_at = ? WHERE id = ?`).run(new Date().toISOString(), id);
	},

	remove(id: string): boolean {
		const result = getDatabase().prepare(`DELETE FROM ${TABLE} WHERE id = ?`).run(id) as { changes: number };
		return result.changes > 0;
	},

	/** Everything that points at a key, for "Used by" and delete checks. */
	usages(): Array<{ kind: 'git-auth' | 'git-signing' | 'ssh-host'; key_id: string; id: string; label: string }> {
		const db = getDatabase();
		return [
			...(db
				.prepare(
					`SELECT 'git-auth' AS kind, ssh_key_id AS key_id, id, label FROM git_identities
					 WHERE ssh_key_id IS NOT NULL AND auth_method = 'ssh-key'`
				)
				.all() as never[]),
			...(db
				.prepare(
					`SELECT 'git-signing' AS kind, signing_key_id AS key_id, id, label FROM git_identities
					 WHERE signing_key_id IS NOT NULL`
				)
				.all() as never[]),
			...(db
				.prepare(
					`SELECT 'ssh-host' AS kind, ssh_key_id AS key_id, id, name AS label FROM ssh_connections
					 WHERE ssh_key_id IS NOT NULL AND auth_method = 'key'`
				)
				.all() as never[])
		];
	},

	/** Drop every reference to a key, for a delete the user confirmed. */
	detach(id: string): void {
		const db = getDatabase();
		db.prepare('UPDATE git_identities SET ssh_key_id = NULL WHERE ssh_key_id = ?').run(id);
		db.prepare('UPDATE git_identities SET signing_key_id = NULL WHERE signing_key_id = ?').run(id);
		db.prepare('UPDATE ssh_connections SET ssh_key_id = NULL WHERE ssh_key_id = ?').run(id);
	}
};

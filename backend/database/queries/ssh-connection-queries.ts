import { getDatabase } from '../index';
import { openRow, sealFor } from '../crypto';
import type { DBSshConnectionRow } from '$shared/types/database/schema';
import type { SshAuthMethod, SshConnection, SshConnectionInput } from '$shared/types/ssh';

// Password, private key and passphrase are sealed at rest (see
// backend/database/crypto). Reads open them before anything else touches the
// row, so the dialler and the panel are unchanged.
const TABLE = 'ssh_connections';

/** Open the sealed columns on a row straight out of SQLite. */
function openConnectionRow<T extends DBSshConnectionRow | null>(row: T): T {
	return (row ? openRow(TABLE, row) : row) as T;
}

function rowToConnection(row: DBSshConnectionRow): SshConnection {
	return {
		id: row.id,
		name: row.name,
		host: row.host,
		port: row.port,
		username: row.username,
		// A stored-key host is `key` + a key id in the table (see migration 100).
		authMethod: (row.auth_method === 'key' && row.ssh_key_id ? 'clopen-key' : row.auth_method) as SshAuthMethod,
		password: row.password,
		privateKey: row.private_key,
		privateKeyPath: row.private_key_path,
		passphrase: row.passphrase,
		agentSocket: row.agent_socket,
		sshKeyId: row.ssh_key_id,
		jumpConnectionId: row.jump_connection_id,
		initialPath: row.initial_path,
		keepaliveSeconds: row.keepalive_seconds,
		strictHostKey: row.strict_host_key === 1,
		color: row.color,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		lastUsedAt: row.last_used_at
	};
}

/**
 * Strip every secret before a connection leaves the server. The client only
 * ever needs to know *whether* a credential is set, which it infers from the
 * auth method — mirrors db-client's redactConnectionSecrets.
 */
function redactConnectionSecrets(connection: SshConnection): SshConnection {
	return {
		...connection,
		password: null,
		privateKey: null,
		passphrase: null
	};
}

/**
 * An empty string in a patch means "the form did not re-send this secret",
 * not "clear it" — otherwise editing the name of a key-authenticated host
 * would wipe the key.
 */
function preserveExistingSecret(patchValue: string | undefined, existingValue: string | null): string | null {
	if (patchValue === undefined || patchValue === '') return existingValue;
	return patchValue;
}

function getRowById(id: string): DBSshConnectionRow | null {
	const db = getDatabase();
	return openConnectionRow(db.prepare('SELECT * FROM ssh_connections WHERE id = ?').get(id) as DBSshConnectionRow | null);
}

/**
 * True when adding `jumpConnectionId` as `connectionId`'s bastion would create
 * a cycle (A jumps through B which jumps back through A). Walking the chain is
 * cheap and stops an unbounded connect loop at save time rather than at dial time.
 */
function wouldCycle(connectionId: string, jumpConnectionId: string | null): boolean {
	let cursor = jumpConnectionId;
	const visited = new Set<string>([connectionId]);
	while (cursor) {
		if (visited.has(cursor)) return true;
		visited.add(cursor);
		cursor = getRowById(cursor)?.jump_connection_id ?? null;
	}
	return false;
}

/** The table only knows `key`; a stored-key host is `key` plus `ssh_key_id`. */
function storedAuthMethod(method: SshAuthMethod | undefined): string {
	return method === 'clopen-key' ? 'key' : (method ?? 'password');
}

function insertConnection(input: SshConnectionInput): SshConnection {
	const db = getDatabase();
	const usesStoredKey = input.authMethod === 'clopen-key';
	if (usesStoredKey && !input.sshKeyId) throw new Error('Choose a key');
	const id = crypto.randomUUID();
	const now = new Date().toISOString();

	db.prepare(`
		INSERT INTO ssh_connections (
			id, name, host, port, username, auth_method,
			password, private_key, private_key_path, passphrase, agent_socket, ssh_key_id,
			jump_connection_id, initial_path, keepalive_seconds, strict_host_key,
			color, created_at, updated_at, last_used_at
		) VALUES (
			?, ?, ?, ?, ?, ?,
			?, ?, ?, ?, ?, ?,
			?, ?, ?, ?,
			?, ?, ?, ?
		)
	`).run(
		id,
		input.name,
		input.host,
		input.port ?? 22,
		input.username,
		storedAuthMethod(input.authMethod),
		sealFor(TABLE, 'password', input.password || null),
		sealFor(TABLE, 'private_key', usesStoredKey ? null : input.privateKey || null),
		input.privateKeyPath || null,
		sealFor(TABLE, 'passphrase', usesStoredKey ? null : input.passphrase || null),
		input.agentSocket || null,
		usesStoredKey ? input.sshKeyId : null,
		input.jumpConnectionId || null,
		input.initialPath || null,
		input.keepaliveSeconds ?? 30,
		input.strictHostKey === false ? 0 : 1,
		input.color || null,
		now,
		now,
		null
	);

	const row = getRowById(id);
	if (!row) throw new Error('ssh connection not found');
	return rowToConnection(row);
}

export const sshConnectionQueries = {
	/** Every connection with its secrets removed — what a client is sent. */
	listRedacted(): SshConnection[] {
		const db = getDatabase();
		const rows = db.prepare(`
			SELECT * FROM ssh_connections
			ORDER BY (last_used_at IS NULL), last_used_at DESC, created_at DESC
		`).all() as DBSshConnectionRow[];
		return rows.map((row) => redactConnectionSecrets(rowToConnection(openConnectionRow(row))));
	},

	getRedacted(id: string): SshConnection | null {
		const row = getRowById(id);
		return row ? redactConnectionSecrets(rowToConnection(row)) : null;
	},

	/** Full connection including secrets — server-side callers only. Throws when missing. */
	require(id: string): SshConnection {
		const row = getRowById(id);
		if (!row) {
			throw new Error('ssh connection not found');
		}
		return rowToConnection(row);
	},

	get(id: string): SshConnection | null {
		const row = getRowById(id);
		return row ? rowToConnection(row) : null;
	},

	createRedacted(input: SshConnectionInput): SshConnection {
		if (input.jumpConnectionId && !getRowById(input.jumpConnectionId)) {
			throw new Error('Jump host not found');
		}
		return redactConnectionSecrets(insertConnection(input));
	},

	update(id: string, patch: Partial<SshConnectionInput>): SshConnection {
		const db = getDatabase();
		const existing = getRowById(id);
		if (!existing) throw new Error('ssh connection not found');

		const sets: string[] = [];
		const values: unknown[] = [];
		const push = (column: string, value: unknown): void => {
			sets.push(`${column} = ?`);
			values.push(value);
		};

		if (patch.name !== undefined) push('name', patch.name);
		if (patch.host !== undefined) push('host', patch.host);
		if (patch.port !== undefined) push('port', patch.port ?? 22);
		if (patch.username !== undefined) push('username', patch.username);
		if (patch.authMethod !== undefined) {
			push('auth_method', storedAuthMethod(patch.authMethod));
			if (patch.authMethod === 'clopen-key') {
				const keyId = patch.sshKeyId ?? existing.ssh_key_id;
				if (!keyId) throw new Error('Choose a key');
				push('ssh_key_id', keyId);
				// The pasted key is replaced by the stored one, not kept beside it.
				push('private_key', null);
				push('passphrase', null);
			} else {
				push('ssh_key_id', null);
			}
		} else if (patch.sshKeyId && existing.ssh_key_id) {
			push('ssh_key_id', patch.sshKeyId);
		}
		if (patch.privateKeyPath !== undefined) push('private_key_path', patch.privateKeyPath || null);
		if (patch.agentSocket !== undefined) push('agent_socket', patch.agentSocket || null);
		if (patch.initialPath !== undefined) push('initial_path', patch.initialPath || null);
		if (patch.keepaliveSeconds !== undefined) push('keepalive_seconds', patch.keepaliveSeconds ?? 30);
		if (patch.strictHostKey !== undefined) push('strict_host_key', patch.strictHostKey ? 1 : 0);
		if (patch.color !== undefined) push('color', patch.color || null);

		if (patch.jumpConnectionId !== undefined) {
			const jumpConnectionId = patch.jumpConnectionId || null;
			if (jumpConnectionId && !getRowById(jumpConnectionId)) {
				throw new Error('Jump host not found');
			}
			if (jumpConnectionId === id) {
				throw new Error('A host cannot jump through itself');
			}
			if (wouldCycle(id, jumpConnectionId)) {
				throw new Error('That jump host would create a loop');
			}
			push('jump_connection_id', jumpConnectionId);
		}

		if (patch.password !== undefined) push('password', sealFor(TABLE, 'password', preserveExistingSecret(patch.password, existing.password)));
		const storedKeyChosen = patch.authMethod === 'clopen-key';
		if (patch.privateKey !== undefined && !storedKeyChosen) push('private_key', sealFor(TABLE, 'private_key', preserveExistingSecret(patch.privateKey, existing.private_key)));
		if (patch.passphrase !== undefined && !storedKeyChosen) push('passphrase', sealFor(TABLE, 'passphrase', preserveExistingSecret(patch.passphrase, existing.passphrase)));

		push('updated_at', new Date().toISOString());

		values.push(id);
		db.prepare(`UPDATE ssh_connections SET ${sets.join(', ')} WHERE id = ?`).run(...values);

		const row = getRowById(id);
		if (!row) throw new Error('ssh connection not found');
		return rowToConnection(row);
	},

	updateRedacted(id: string, patch: Partial<SshConnectionInput>): SshConnection {
		this.require(id);
		return redactConnectionSecrets(this.update(id, patch));
	},

	delete(id: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM ssh_connections WHERE id = ?').run(id);
	},

	markUsed(id: string): void {
		const db = getDatabase();
		db.prepare('UPDATE ssh_connections SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), id);
	}
};

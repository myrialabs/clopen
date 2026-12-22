/**
 * The SSH key store — CRUD, the machine's own `~/.ssh` keys, and export.
 *
 * A private key never leaves this module towards a client: `toDTO` keeps the
 * public half and reduces the passphrase to a boolean. Server-side users (the
 * SSH dialler, the agent) read key material through `material()`.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { sshKeyQueries, type SshKeyRow } from '$backend/database/queries';
import { getClopenDir } from '$backend/utils/paths';
import { debug } from '$shared/utils/logger';
import type {
	MachineSshKey,
	SshKeyDTO,
	SshKeyGenerateInput,
	SshKeyImportInput,
	SshKeyUpdateInput,
	SshKeyUsage
} from '$shared/types/ssh-keys';
import { keyIdentity, keyTypeLabel, parsePublicKeyLine, slugify } from './format';
import {
	generateKeyPair,
	keyFilePath,
	keysRoot,
	parsePrivateKey,
	publicLineOf,
	publicPartsOf,
	removeKeyFiles,
	writeKeyFiles
} from './keys';

function usageMap(): Map<string, SshKeyUsage[]> {
	const map = new Map<string, SshKeyUsage[]>();
	for (const usage of sshKeyQueries.usages()) {
		const list = map.get(usage.key_id) ?? [];
		list.push({ kind: usage.kind, id: usage.id, label: usage.label });
		map.set(usage.key_id, list);
	}
	return map;
}

function toDTO(row: SshKeyRow, usages: Map<string, SshKeyUsage[]>): SshKeyDTO {
	const parsed = row.public_key ? parsePublicKeyLine(row.public_key) : null;
	return {
		id: row.id,
		label: row.label,
		keyType: row.key_type,
		typeLabel: keyTypeLabel(row.key_type, parsed?.blob),
		publicKey: row.public_key,
		comment: row.comment,
		fingerprintSha256: row.fingerprint_sha256,
		fingerprintMd5: row.fingerprint_md5,
		source: row.source,
		hasPassphrase: !!row.passphrase,
		agentEnabled: row.agent_enabled === 1,
		exportedPath: row.exported_path,
		keyPath: keyFilePath(row.id),
		usedBy: usages.get(row.id) ?? [],
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		lastUsedAt: row.last_used_at
	};
}

function requireRow(id: string): SshKeyRow {
	const row = sshKeyQueries.getById(id);
	if (!row) throw new Error('SSH key not found');
	return row;
}

function assertLabel(label: string, exceptId?: string): string {
	const trimmed = label.trim();
	if (!trimmed) throw new Error('A key needs a name');
	if (sshKeyQueries.labelTaken(trimmed, exceptId)) throw new Error(`You already have a key called "${trimmed}"`);
	return trimmed;
}

function assertNotStored(publicKey: string): void {
	const identity = keyIdentity(publicKey);
	if (!identity) return;
	const existing = sshKeyQueries.list().find((row) => keyIdentity(row.public_key) === identity);
	if (existing) throw new Error(`This key is already stored as "${existing.label}"`);
}

/** Tell everything that caches key state (agent, git config files) to re-read. */
async function keysChanged(): Promise<void> {
	const { refreshScopeConfigs } = await import('$backend/git/identity/scope-config');
	await refreshScopeConfigs();
}

async function store(label: string, privateKey: string, passphrase: string | null, publicKey: string, source: 'generated' | 'imported'): Promise<SshKeyDTO> {
	const parts = publicPartsOf(publicKey);
	if (!parts) throw new Error('Could not read the public half of this key');
	const id = randomUUID();
	const row = sshKeyQueries.create(id, {
		label,
		keyType: parts.keyType,
		publicKey: parts.publicKey,
		privateKey,
		passphrase,
		comment: parts.comment,
		fingerprintSha256: parts.fingerprintSha256,
		fingerprintMd5: parts.fingerprintMd5,
		source
	});
	const strict = await writeKeyFiles(id, privateKey, parts.publicKey);
	if (!strict) debug.warn('ssh', `Key "${label}" could not be given strict permissions; ssh may refuse it`);
	debug.log('ssh', `Stored SSH key "${label}" (${source})`);
	return toDTO(row, usageMap());
}

export const sshKeyService = {
	list(): SshKeyDTO[] {
		const usages = usageMap();
		return sshKeyQueries.list().map((row) => toDTO(row, usages));
	},

	get(id: string): SshKeyDTO | null {
		const row = sshKeyQueries.getById(id);
		return row ? toDTO(row, usageMap()) : null;
	},

	async generate(input: SshKeyGenerateInput): Promise<SshKeyDTO> {
		const label = assertLabel(input.label);
		const comment = input.comment?.trim() || `${label} (clopen)`;
		const { privateKey, publicKey } = generateKeyPair(input.type, comment, input.bits);
		return store(label, privateKey, null, publicKey, 'generated');
	},

	async importKey(input: SshKeyImportInput): Promise<SshKeyDTO> {
		const label = assertLabel(input.label);
		const key = parsePrivateKey(input.privateKey, input.passphrase);
		const publicKey = publicLineOf(key);
		assertNotStored(publicKey);
		return store(label, `${input.privateKey.trim()}\n`, input.passphrase || null, publicKey, 'imported');
	},

	/** Import a private key file from this machine, e.g. one found in `~/.ssh`. */
	async importFile(path: string, label: string, passphrase?: string): Promise<SshKeyDTO> {
		let privateKey: string;
		try {
			privateKey = await readFile(path, 'utf8');
		} catch (error) {
			throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
		}
		return this.importKey({ label, privateKey, passphrase });
	},

	async update(id: string, input: SshKeyUpdateInput): Promise<SshKeyDTO> {
		requireRow(id);
		const row = sshKeyQueries.update(id, {
			...(input.label !== undefined && { label: assertLabel(input.label, id) }),
			...(input.agentEnabled !== undefined && { agentEnabled: input.agentEnabled })
		});
		return toDTO(row!, usageMap());
	},

	/**
	 * Delete a key. Refused while something uses it unless `force` — then the
	 * git accounts and hosts that used it lose their key and must pick another.
	 */
	async remove(id: string, force = false): Promise<void> {
		const row = requireRow(id);
		const usedBy = usageMap().get(id) ?? [];
		if (usedBy.length > 0 && !force) {
			throw new Error(`"${row.label}" is still used by ${usedBy.map((u) => u.label).join(', ')}`);
		}
		sshKeyQueries.detach(id);
		sshKeyQueries.remove(id);
		await removeKeyFiles(id);
		await keysChanged();
		debug.log('ssh', `Removed SSH key "${row.label}"`);
	},

	/**
	 * Copy a key into `~/.ssh` so tools outside Clopen can use it. Never
	 * overwrites: an existing file there is somebody's key.
	 */
	async exportToSshDir(id: string, fileName?: string): Promise<SshKeyDTO> {
		const row = requireRow(id);
		const name = (fileName?.trim() || `id_${row.key_type === 'ssh-rsa' ? 'rsa' : row.key_type.startsWith('ecdsa') ? 'ecdsa' : 'ed25519'}_${slugify(row.label)}`).replace(/\.pub$/, '');
		if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('Use only letters, numbers, dot, dash and underscore in the file name');
		const dir = join(homedir(), '.ssh');
		const path = join(dir, name);
		if (existsSync(path) || existsSync(`${path}.pub`)) {
			throw new Error(`${path} already exists. Choose another file name`);
		}
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await writeFile(path, row.private_key.endsWith('\n') ? row.private_key : `${row.private_key}\n`, { mode: 0o600 });
		await chmod(path, 0o600).catch(() => {});
		if (row.public_key) await writeFile(`${path}.pub`, `${row.public_key}\n`, { mode: 0o644 });
		const updated = sshKeyQueries.update(id, { exportedPath: path });
		debug.log('ssh', `Exported SSH key "${row.label}" to ${path}`);
		return toDTO(updated!, usageMap());
	},

	/** Public keys in the machine's `~/.ssh`, read-only. */
	async machineKeys(): Promise<MachineSshKey[]> {
		const dir = join(homedir(), '.ssh');
		let entries: string[];
		try {
			entries = await readdir(dir);
		} catch {
			return [];
		}
		const stored = new Map(
			sshKeyQueries
				.list()
				.map((row) => [keyIdentity(row.public_key), row.id] as const)
				.filter(([identity]) => identity !== null)
		);
		const result: MachineSshKey[] = [];
		for (const entry of entries.filter((name) => name.endsWith('.pub')).sort()) {
			const publicKeyPath = join(dir, entry);
			try {
				const line = (await readFile(publicKeyPath, 'utf8')).split('\n').find((l) => l.trim()) ?? '';
				const parts = publicPartsOf(line);
				if (!parts) continue;
				const privatePath = publicKeyPath.slice(0, -4);
				const parsed = parsePublicKeyLine(parts.publicKey)!;
				result.push({
					publicKeyPath,
					privateKeyPath: existsSync(privatePath) ? privatePath : null,
					keyType: parts.keyType,
					typeLabel: keyTypeLabel(parts.keyType, parsed.blob),
					publicKey: parts.publicKey,
					comment: parts.comment,
					fingerprintSha256: parts.fingerprintSha256,
					fingerprintMd5: parts.fingerprintMd5,
					importedAs: stored.get(keyIdentity(parts.publicKey)) ?? null
				});
			} catch (error) {
				debug.warn('ssh', `Could not read ${basename(publicKeyPath)}:`, error);
			}
		}
		return result;
	},

	/** Key material for the dialler and the agent. Server-side only. */
	material(id: string): { privateKey: string; passphrase: string | null; publicKey: string; label: string } | null {
		const row = sshKeyQueries.getById(id);
		if (!row) return null;
		return { privateKey: row.private_key, passphrase: row.passphrase, publicKey: row.public_key, label: row.label };
	},

	/**
	 * Make sure every key has its files and its public half. Runs at startup and
	 * after a restore, where the database exists but the files may not.
	 */
	async bootstrap(): Promise<void> {
		for (const row of sshKeyQueries.list()) {
			try {
				let publicKey = row.public_key;
				if (!publicKey && !row.passphrase) {
					const key = parsePrivateKey(row.private_key, null);
					const parts = publicPartsOf(publicLineOf(key));
					if (parts) {
						sshKeyQueries.setPublicParts(row.id, parts);
						publicKey = parts.publicKey;
					}
				}
				if (!existsSync(keyFilePath(row.id))) await writeKeyFiles(row.id, row.private_key, publicKey);
			} catch (error) {
				debug.warn('ssh', `Could not prepare SSH key "${row.label}":`, error);
			}
		}
		const removedLegacy = await removeLegacyIdentityKeyFiles();
		await mkdir(keysRoot(), { recursive: true, mode: 0o700 }).catch(() => {});
		// Open terminals read git's key path from per-project config files; after
		// keys moved into the store those still named the old location.
		if (removedLegacy) await keysChanged();
	}
};

/**
 * Git accounts used to keep their key in `git-identities/<id>/id_key`. Those
 * keys now live in the store, so the old copies are deleted.
 */
async function removeLegacyIdentityKeyFiles(): Promise<boolean> {
	const dir = join(getClopenDir(), 'git-identities');
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch {
		return false;
	}
	let removed = false;
	for (const entry of entries) {
		if (entry === 'projects') continue;
		if (existsSync(join(dir, entry, 'id_key'))) {
			await rm(join(dir, entry), { recursive: true, force: true }).catch(() => {});
			removed = true;
		}
	}
	return removed;
}

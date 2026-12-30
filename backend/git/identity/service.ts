/**
 * The git identity service — CRUD and the DTO boundary.
 *
 * One rule governs this module: A SECRET NEVER LEAVES IT. `toDTO` reduces the
 * SSH key, its passphrase, and the HTTPS token to booleans, so no code path
 * above this file can accidentally serialise one to a browser. The public key
 * is the deliberate exception — it is public, and the user needs to copy it.
 *
 * SSH keys live in the key store (`backend/ssh-keys`); an account only links
 * to one for pushing (`ssh_key_id`) and one for signing (`signing_key_id`).
 */

import { randomUUID } from 'node:crypto';
import {
	gitIdentityQueries,
	gitIdentityBindingQueries,
	parseHosts,
	sshKeyQueries,
	type GitIdentityRow
} from '$backend/database/queries';
import { debug } from '$shared/utils/logger';
import type {
	GeneratedSshKey,
	GitIdentityDTO,
	GitIdentityInput
} from '$shared/types/git-identity';
import { sshKeyService } from '$backend/ssh-keys/service';
import { keyIdentity } from '$backend/ssh-keys/format';
import { parsePrivateKey, publicLineOf } from '$backend/ssh-keys/keys';
import { syncLocalMachineIdentity } from './import-local';
import { refreshScopeConfigs, writeScopeConfig } from './scope-config';

/** Strip a row down to what a client may see. */
export function toDTO(row: GitIdentityRow): GitIdentityDTO {
	const key = row.ssh_key_id ? sshKeyQueries.getById(row.ssh_key_id) : null;
	return {
		id: row.id,
		label: row.label,
		name: row.name,
		email: row.email,
		authMethod: row.auth_method,
		hosts: parseHosts(row.hosts),
		sshKeyId: key ? key.id : null,
		signingKeyId: row.signing_key_id,
		sshPublicKey: key?.public_key || null,
		hasSshKey: !!key,
		hasSshPassphrase: !!key?.passphrase,
		hasHttpsToken: !!row.https_token,
		httpsUsername: row.https_username,
		integrationAccountId: row.integration_account_id,
		isDefault: row.is_default === 1,
		source: row.source,
		// Mirrored rows are not deletable: the machine's config still exists, so a
		// delete would only be undone by the next list read.
		canDelete: row.source !== 'local-machine',
		createdAt: row.created_at,
		updatedAt: row.updated_at
	};
}

function assertValid(input: GitIdentityInput): void {
	if (!input.label.trim()) throw new Error('An identity needs a label');
	if (!input.name.trim()) throw new Error('An identity needs a name');
	const email = input.email.trim();
	// Deliberately loose. Git accepts anything without whitespace or angle
	// brackets as an email, and rejecting an address a host does accept would be
	// the more annoying failure.
	if (!email || /[\s<>]/.test(email)) throw new Error('That email is not usable in a git commit');
}

/** A key-store name not taken yet, starting from the account's label. */
function freeKeyLabel(base: string): string {
	let label = base;
	for (let n = 2; sshKeyQueries.labelTaken(label); n++) label = `${base} (${n})`;
	return label;
}

function assertKey(id: string | null | undefined): void {
	if (id && !sshKeyQueries.getById(id)) throw new Error('That SSH key no longer exists');
}

/**
 * A private key pasted into the account form goes into the key store, and the
 * account links to it. A key that is already stored is linked, not duplicated.
 */
async function storePastedKey(label: string, input: GitIdentityInput): Promise<string | undefined> {
	const pasted = input.sshPrivateKey?.trim();
	if (!pasted) return undefined;
	const publicLine = publicLineOf(parsePrivateKey(pasted, input.sshPassphrase));
	const wanted = keyIdentity(publicLine);
	const existing = sshKeyQueries.list().find((row) => keyIdentity(row.public_key) === wanted);
	if (existing) return existing.id;
	const key = await sshKeyService.importKey({
		label: freeKeyLabel(label),
		privateKey: pasted,
		passphrase: input.sshPassphrase ?? undefined
	});
	return key.id;
}

export const gitIdentityService = {
	/**
	 * Every identity, mirroring the machine's git config first.
	 *
	 * Done on the read rather than at startup because it is the moment the result
	 * is actually about to be shown. It is idempotent and only writes once.
	 */
	async list(): Promise<GitIdentityDTO[]> {
		await syncLocalMachineIdentity();
		return gitIdentityQueries.list().map(toDTO);
	},

	get(id: string): GitIdentityDTO | null {
		const row = gitIdentityQueries.getById(id);
		return row ? toDTO(row) : null;
	},

	async create(input: GitIdentityInput): Promise<GitIdentityDTO> {
		assertValid(input);
		if (gitIdentityQueries.labelTaken(input.label.trim())) {
			throw new Error(`You already have an identity called "${input.label.trim()}"`);
		}

		assertKey(input.sshKeyId);
		assertKey(input.signingKeyId);
		const pastedKeyId = await storePastedKey(input.label.trim(), input);

		const id = randomUUID();
		let row = gitIdentityQueries.create(id, {
			label: input.label.trim(),
			name: input.name.trim(),
			email: input.email.trim(),
			authMethod: input.authMethod,
			hosts: input.hosts,
			httpsUsername: input.httpsUsername ?? null,
			httpsToken: input.httpsToken ?? null,
			integrationAccountId: input.integrationAccountId ?? null,
			sshKeyId: pastedKeyId ?? input.sshKeyId ?? null,
			signingKeyId: input.signingKeyId ?? null
		});

		// The first identity created becomes the default — otherwise it would sit
		// there doing nothing until someone found the toggle, which reads as the
		// feature being broken.
		if (input.isDefault || gitIdentityQueries.list().length === 1) {
			gitIdentityQueries.setDefault(id);
			row = gitIdentityQueries.getById(id)!;
		}

		// Terminals that are already open read their identity from a file, so it is
		// rewritten here — otherwise the new account would only reach tabs opened
		// after this point.
		await refreshScopeConfigs();

		debug.log('git', `Created git identity "${row.label}"`);
		return toDTO(row);
	},

	async update(id: string, input: GitIdentityInput): Promise<GitIdentityDTO> {
		assertValid(input);
		const existing = gitIdentityQueries.getById(id);
		if (!existing) throw new Error('Identity not found');
		if (gitIdentityQueries.labelTaken(input.label.trim(), id)) {
			throw new Error(`You already have an identity called "${input.label.trim()}"`);
		}

		assertKey(input.sshKeyId);
		assertKey(input.signingKeyId);
		const pastedKeyId = await storePastedKey(input.label.trim(), input);

		let row = gitIdentityQueries.update(id, {
			label: input.label.trim(),
			name: input.name.trim(),
			email: input.email.trim(),
			authMethod: input.authMethod,
			hosts: input.hosts,
			sshPublicKey: existing.ssh_public_key,
			httpsUsername: input.httpsUsername ?? null,
			// `undefined` keeps the stored secret or link, `null` clears it — the
			// distinction the query layer depends on.
			httpsToken: input.httpsToken,
			integrationAccountId: input.integrationAccountId ?? null,
			sshKeyId: pastedKeyId ?? input.sshKeyId,
			signingKeyId: input.signingKeyId
			// `source` is deliberately absent: the update statement does not touch
			// that column, so an edited mirror stays a mirror — and stays
			// undeletable, because the machine config it reflects is still there.
		});
		if (!row) throw new Error('Identity not found');

		if (input.isDefault && row.is_default !== 1) {
			gitIdentityQueries.setDefault(id);
			row = gitIdentityQueries.getById(id)!;
		}

		await refreshScopeConfigs();

		debug.log('git', `Updated git identity "${row.label}"`);
		return toDTO(row);
	},

	async remove(id: string): Promise<void> {
		const row = gitIdentityQueries.getById(id);
		if (!row) throw new Error('Identity not found');
		if (row.source === 'local-machine') {
			throw new Error(
				"This account mirrors the machine's own git config, so it cannot be deleted. Edit it instead."
			);
		}

		// The key stays in Settings → Git → SSH Keys; only the account goes.
		gitIdentityQueries.remove(id);

		// Deleting the default leaves none, so the next one in the list takes over
		// rather than every project silently losing its identity.
		if (row.is_default === 1) {
			const remaining = gitIdentityQueries.list();
			if (remaining.length > 0) gitIdentityQueries.setDefault(remaining[0]!.id);
		}

		await refreshScopeConfigs();

		debug.log('git', `Removed git identity "${row.label}"`);
	},

	async setDefault(id: string): Promise<GitIdentityDTO> {
		const row = gitIdentityQueries.getById(id);
		if (!row) throw new Error('Identity not found');
		gitIdentityQueries.setDefault(id);
		// Every project that inherits the default is affected, not just one.
		await refreshScopeConfigs();
		return toDTO(gitIdentityQueries.getById(id)!);
	},

	/**
	 * Generate a key in the key store and link it to this account. Only the
	 * public half comes back.
	 */
	async generateKey(id: string): Promise<GeneratedSshKey> {
		const row = gitIdentityQueries.getById(id);
		if (!row) throw new Error('Identity not found');

		const key = await sshKeyService.generate({
			label: freeKeyLabel(row.label),
			type: 'ed25519',
			comment: `${row.email} (clopen)`
		});

		gitIdentityQueries.update(id, {
			label: row.label,
			name: row.name,
			email: row.email,
			authMethod: 'ssh-key',
			hosts: parseHosts(row.hosts),
			sshPublicKey: row.ssh_public_key,
			httpsUsername: row.https_username,
			integrationAccountId: row.integration_account_id,
			sshKeyId: key.id
		});

		await refreshScopeConfigs();

		debug.log('git', `Generated SSH key for identity "${row.label}"`);
		return { publicKey: key.publicKey, fingerprint: key.fingerprintSha256 };
	},

	/** Bind a project to an identity. */
	async bind(projectId: string, identityId: string | null): Promise<void> {
		if (identityId === null) {
			gitIdentityBindingQueries.clear(projectId);
		} else {
			if (!gitIdentityQueries.getById(identityId)) throw new Error('Identity not found');
			gitIdentityBindingQueries.set(projectId, identityId);
		}
		// Only this project's file can have changed, so only it is rewritten.
		await writeScopeConfig(projectId);
	},

	/** How many projects would lose their binding if this identity went away. */
	bindingCount(identityId: string): number {
		return gitIdentityBindingQueries.countForIdentity(identityId);
	}
};

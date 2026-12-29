/**
 * Settings → Git → SSH Keys. Every response is a DTO from `backend/ssh-keys`, so no
 * private key or passphrase reaches a client from here.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { sshKeyService } from '$backend/ssh-keys/service';
import { sshAgent } from '$backend/ssh-keys/agent';
import { sshKeyHosts } from '$backend/ssh-keys/hosts';
import { installKeyOnHost } from '$backend/ssh-keys/install';
import { requireSshConnection } from '../ssh/access';
import type { SshKeyType } from '$shared/types/ssh-keys';
import type { SshConnectionInput } from '$shared/types/ssh';

const KEY_TYPE = t.Union([t.Literal('ed25519'), t.Literal('rsa'), t.Literal('ecdsa')]);

export const sshKeysRouter = createRouter()
	.http('ssh-keys:list', {
		data: t.Object({}),
		response: t.Any()
	}, async () => {
		return { keys: sshKeyService.list(), agent: sshAgent.status() };
	})

	.http('ssh-keys:machine', {
		data: t.Object({}),
		response: t.Any()
	}, async () => {
		return { keys: await sshKeyService.machineKeys() };
	})

	.http('ssh-keys:generate', {
		data: t.Object({
			label: t.String({ minLength: 1 }),
			type: KEY_TYPE,
			bits: t.Optional(t.Number()),
			comment: t.Optional(t.String())
		}),
		response: t.Any()
	}, async ({ data }) => {
		return { key: await sshKeyService.generate({ ...data, type: data.type as SshKeyType }) };
	})

	.http('ssh-keys:import', {
		data: t.Object({
			label: t.String({ minLength: 1 }),
			privateKey: t.String({ minLength: 1 }),
			passphrase: t.Optional(t.String())
		}),
		response: t.Any()
	}, async ({ data }) => {
		return { key: await sshKeyService.importKey(data) };
	})

	/** Import a private key file from the Clopen machine, e.g. one listed from `~/.ssh`. */
	.http('ssh-keys:import-file', {
		data: t.Object({
			path: t.String({ minLength: 1 }),
			label: t.String({ minLength: 1 }),
			passphrase: t.Optional(t.String())
		}),
		response: t.Any()
	}, async ({ data }) => {
		return { key: await sshKeyService.importFile(data.path, data.label, data.passphrase) };
	})

	.http('ssh-keys:update', {
		data: t.Object({
			id: t.String(),
			label: t.Optional(t.String({ minLength: 1 })),
			agentEnabled: t.Optional(t.Boolean())
		}),
		response: t.Any()
	}, async ({ data }) => {
		const { id, ...patch } = data;
		return { key: await sshKeyService.update(id, patch) };
	})

	.http('ssh-keys:delete', {
		data: t.Object({ id: t.String(), force: t.Optional(t.Boolean()) }),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		await sshKeyService.remove(data.id, data.force ?? false);
		return { ok: true };
	})

	.http('ssh-keys:export', {
		data: t.Object({ id: t.String(), fileName: t.Optional(t.String()) }),
		response: t.Any()
	}, async ({ data }) => {
		return { key: await sshKeyService.exportToSshDir(data.id, data.fileName) };
	})

	/** Connected GitHub/GitLab accounts, and whether this key is on each. */
	.http('ssh-keys:host-accounts', {
		data: t.Object({ id: t.String() }),
		response: t.Any()
	}, async ({ data }) => {
		return { accounts: await sshKeyHosts.accounts(data.id) };
	})

	.http('ssh-keys:add-to-host', {
		data: t.Object({
			id: t.String(),
			accountId: t.String(),
			usage: t.Union([t.Literal('auth'), t.Literal('signing')]),
			title: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		await sshKeyHosts.add(data.id, data.accountId, data.usage, data.title);
		return { ok: true };
	})

	/**
	 * Append the key to a host's `authorized_keys` — a saved host, or the one
	 * the host form is about to save (`connection`).
	 */
	.http('ssh-keys:install', {
		data: t.Object({
			keyId: t.String(),
			connectionId: t.Optional(t.String()),
			connection: t.Optional(t.Any()),
			/** One-off password, for a host with no working login saved yet. Never stored. */
			password: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data }) => {
		if (data.connectionId) {
			requireSshConnection(data.connectionId);
			await installKeyOnHost({ connectionId: data.connectionId }, data.keyId, data.password || undefined);
		} else if (data.connection && typeof data.connection === 'object' && 'host' in data.connection) {
			await installKeyOnHost({ input: data.connection as SshConnectionInput }, data.keyId, data.password || undefined);
		} else {
			throw new Error('Choose a host');
		}
		return { ok: true };
	});

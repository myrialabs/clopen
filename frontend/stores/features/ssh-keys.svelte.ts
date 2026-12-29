/**
 * SSH Keys store — the shared key store (Settings → Git → SSH Keys), also read by
 * Git identities and the SSH Client host form to offer a key.
 *
 * Holds public halves only: the server never sends a private key.
 */

import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import type {
	MachineSshKey,
	SshAgentStatus,
	SshKeyDTO,
	SshKeyGenerateInput,
	SshKeyHostAccount,
	SshKeyHostUsage,
	SshKeyImportInput,
	SshKeyUpdateInput
} from '$shared/types/ssh-keys';
import type { SshConnectionInput } from '$shared/types/ssh';

let keys = $state<SshKeyDTO[]>([]);
let machineKeys = $state<MachineSshKey[]>([]);
let agent = $state<SshAgentStatus | null>(null);
let loaded = $state(false);

export const sshKeysStore = {
	get keys() {
		return keys;
	},
	get machineKeys() {
		return machineKeys;
	},
	get agent() {
		return agent;
	},
	get loaded() {
		return loaded;
	},

	async refresh(force = false): Promise<void> {
		if (loaded && !force) return;
		try {
			const result = await ws.http('ssh-keys:list', {});
			keys = result.keys;
			agent = result.agent;
			loaded = true;
		} catch (error) {
			debug.error('ssh', 'Could not load SSH keys:', error);
		}
	},

	async refreshMachine(): Promise<void> {
		try {
			const result = await ws.http('ssh-keys:machine', {});
			machineKeys = result.keys;
		} catch (error) {
			debug.warn('ssh', 'Could not read ~/.ssh:', error);
		}
	},

	async generate(input: SshKeyGenerateInput): Promise<SshKeyDTO> {
		const result = await ws.http('ssh-keys:generate', input);
		await this.refresh(true);
		return result.key;
	},

	async importKey(input: SshKeyImportInput): Promise<SshKeyDTO> {
		const result = await ws.http('ssh-keys:import', input);
		await Promise.all([this.refresh(true), this.refreshMachine()]);
		return result.key;
	},

	async importFile(path: string, label: string, passphrase?: string): Promise<SshKeyDTO> {
		const result = await ws.http('ssh-keys:import-file', { path, label, ...(passphrase && { passphrase }) });
		await Promise.all([this.refresh(true), this.refreshMachine()]);
		return result.key;
	},

	async update(id: string, patch: SshKeyUpdateInput): Promise<SshKeyDTO> {
		const result = await ws.http('ssh-keys:update', { id, ...patch });
		await this.refresh(true);
		return result.key;
	},

	async remove(id: string, force = false): Promise<void> {
		await ws.http('ssh-keys:delete', { id, force });
		await Promise.all([this.refresh(true), this.refreshMachine()]);
	},

	async exportToSshDir(id: string, fileName?: string): Promise<SshKeyDTO> {
		const result = await ws.http('ssh-keys:export', { id, ...(fileName && { fileName }) });
		await Promise.all([this.refresh(true), this.refreshMachine()]);
		return result.key;
	},

	async hostAccounts(id: string): Promise<SshKeyHostAccount[]> {
		const result = await ws.http('ssh-keys:host-accounts', { id });
		return result.accounts;
	},

	async addToHost(id: string, accountId: string, usage: SshKeyHostUsage): Promise<void> {
		await ws.http('ssh-keys:add-to-host', { id, accountId, usage });
	},

	/** Install on a saved host (id) or on the host a form is about to save (input). */
	async installOnHost(keyId: string, target: string | SshConnectionInput, password?: string): Promise<void> {
		await ws.http('ssh-keys:install', {
			keyId,
			...(typeof target === 'string' ? { connectionId: target } : { connection: target }),
			...(password && { password })
		});
	}
};

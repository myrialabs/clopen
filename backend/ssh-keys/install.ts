/**
 * "Install on server" — what `ssh-copy-id` does: append a public key to the
 * remote `~/.ssh/authorized_keys`, once, with the permissions sshd demands.
 *
 * The host is reached with its saved login, or with a one-off password when the
 * user has none saved yet (the usual first step before switching to a key).
 */

import { sshConnectionQueries } from '$backend/database/queries';
import { closeChain, dial, runCommandOrThrow, shellQuote } from '$backend/ssh/connect';
import { inputToConnection } from '$backend/ssh/health';
import { debug } from '$shared/utils/logger';
import type { SshConnection, SshConnectionInput } from '$shared/types/ssh';
import { sshKeyService } from './service';

/** A saved host by id, or a host still being filled in (not saved yet). */
export type InstallTarget = { connectionId: string } | { input: SshConnectionInput };

export async function installKeyOnHost(target: InstallTarget, keyId: string, password?: string): Promise<void> {
	const key = sshKeyService.get(keyId);
	if (!key?.publicKey) throw new Error('SSH key not found');
	const saved = 'connectionId' in target ? sshConnectionQueries.require(target.connectionId) : inputToConnection(target.input);
	const connection: SshConnection = password
		? { ...saved, authMethod: 'password', password, sshKeyId: null }
		: saved;

	const line = key.publicKey.trim();
	const script = [
		'umask 077',
		'mkdir -p ~/.ssh',
		'touch ~/.ssh/authorized_keys',
		'chmod 700 ~/.ssh',
		'chmod 600 ~/.ssh/authorized_keys',
		`grep -qxF ${shellQuote(line)} ~/.ssh/authorized_keys || printf '%s\\n' ${shellQuote(line)} >> ~/.ssh/authorized_keys`
	].join(' && ');

	const dialed = await dial(connection);
	try {
		await runCommandOrThrow(dialed.client, `sh -c ${shellQuote(script)}`, 'Could not add the key on the server');
		debug.log('ssh', `Installed key "${key.label}" on ${saved.host}`);
	} finally {
		closeChain(dialed.chain);
	}
}

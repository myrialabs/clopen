/**
 * An SSH host using a key from the key store is stored as `key` + `ssh_key_id`
 * (the table's CHECK predates the store) and must read back as `clopen-key`.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { initializeDatabase } from '../index';
import { sshConnectionQueries } from './ssh-connection-queries';
import { sshKeyService } from '$backend/ssh-keys/service';
import type { SshKeyDTO } from '$shared/types/ssh-keys';

let key: SshKeyDTO;
const connectionIds: string[] = [];

beforeAll(async () => {
	await initializeDatabase();
	key = await sshKeyService.generate({ label: `conn-test-${crypto.randomUUID().slice(0, 8)}`, type: 'ed25519' });
});

afterAll(async () => {
	for (const id of connectionIds) sshConnectionQueries.delete(id);
	await sshKeyService.remove(key.id, true).catch(() => {});
});

describe('ssh connections with a stored key', () => {
	test('round-trips as clopen-key and counts as a use of the key', () => {
		const created = sshConnectionQueries.createRedacted({
			name: 'Stored key host',
			host: 'example.invalid',
			username: 'deploy',
			authMethod: 'clopen-key',
			sshKeyId: key.id
		});
		connectionIds.push(created.id);
		expect(created.authMethod).toBe('clopen-key');
		expect(created.sshKeyId).toBe(key.id);
		expect(sshKeyService.get(key.id)?.usedBy.map((u) => u.id)).toContain(created.id);
	});

	test('switching to a password drops the key link', () => {
		const created = sshConnectionQueries.createRedacted({
			name: 'Switching host',
			host: 'example.invalid',
			username: 'deploy',
			authMethod: 'clopen-key',
			sshKeyId: key.id
		});
		connectionIds.push(created.id);
		const updated = sshConnectionQueries.update(created.id, { authMethod: 'password', password: 'secret' });
		expect(updated.authMethod).toBe('password');
		expect(updated.sshKeyId).toBeNull();
	});

	test('a stored-key host needs a key', () => {
		expect(() =>
			sshConnectionQueries.createRedacted({ name: 'No key', host: 'example.invalid', username: 'x', authMethod: 'clopen-key' })
		).toThrow('Choose a key');
	});

	test('a key in use is not deleted without force', async () => {
		await expect(sshKeyService.remove(key.id)).rejects.toThrow('still used by');
	});
});

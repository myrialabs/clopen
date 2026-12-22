/**
 * The key store against real tools: the Clopen agent answering ssh2 and
 * OpenSSH's own `ssh-add`, and git signing a commit with a stored key.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenSSHAgent, utils, type ParsedKey } from 'ssh2';
import { initializeDatabase } from '$backend/database';
import { buildGitIdentityEnv } from '$backend/git/identity/env';
import type { SshKeyDTO } from '$shared/types/ssh-keys';
import { sshAgent } from './agent';
import { keyFilePath } from './keys';
import { sshKeyService } from './service';

const created: SshKeyDTO[] = [];
let repoDir = '';

function hasTool(name: string): boolean {
	return Bun.which(name) !== null;
}

beforeAll(async () => {
	await initializeDatabase();
	const suffix = crypto.randomUUID().slice(0, 8);
	created.push(await sshKeyService.generate({ label: `agent-test-ed25519-${suffix}`, type: 'ed25519' }));
	created.push(await sshKeyService.generate({ label: `agent-test-ecdsa-${suffix}`, type: 'ecdsa' }));
	created.push(await sshKeyService.generate({ label: `agent-test-rsa-${suffix}`, type: 'rsa', bits: 3072 }));
	await sshAgent.start();
	repoDir = await mkdtemp(join(tmpdir(), 'clopen-sign-repo-'));
});

afterAll(async () => {
	sshAgent.stop();
	for (const key of created) await sshKeyService.remove(key.id, true).catch(() => {});
	if (repoDir) await rm(repoDir, { recursive: true, force: true });
});

function agentClient(): OpenSSHAgent {
	const socket = sshAgent.env().SSH_AUTH_SOCK;
	expect(socket).toBeString();
	return new OpenSSHAgent(socket!);
}

describe('Clopen SSH agent', () => {
	test('lists stored keys under their names', async () => {
		const keys = await new Promise<ParsedKey[]>((resolve, reject) =>
			agentClient().getIdentities((error, list) => (error ? reject(error) : resolve((list ?? []) as ParsedKey[])))
		);
		for (const key of created) {
			const listed = keys.find((k) => k.comment === key.label);
			expect(listed).toBeDefined();
			expect(`${listed!.type} ${listed!.getPublicSSH().toString('base64')}`).toBe(key.publicKey.split(' ').slice(0, 2).join(' '));
		}
	});

	test('signs with each key type, and OpenSSH accepts the signature', async () => {
		if (!hasTool('ssh-keygen')) return;
		// `ssh-keygen -Y sign -f <public key>` asks the agent for the signature,
		// and `-Y check-novalidate` verifies it — OpenSSH on both ends, so a
		// wrongly encoded signature (e.g. ECDSA in DER) fails here.
		for (const key of created) {
			const dir = await mkdtemp(join(tmpdir(), 'clopen-agent-sign-'));
			try {
				await Bun.write(join(dir, 'key.pub'), `${key.publicKey}\n`);
				await Bun.write(join(dir, 'msg'), 'clopen agent test');
				const env = { ...process.env, ...sshAgent.env() } as Record<string, string>;
				const sign = Bun.spawn(['ssh-keygen', '-Y', 'sign', '-n', 'file', '-f', join(dir, 'key.pub'), join(dir, 'msg')], {
					env,
					stdin: 'ignore',
					stdout: 'pipe',
					stderr: 'pipe'
				});
				const signErr = await new Response(sign.stderr).text();
				expect({ key: key.typeLabel, code: await sign.exited, signErr }).toMatchObject({ code: 0 });
				const check = Bun.spawn(['ssh-keygen', '-Y', 'check-novalidate', '-n', 'file', '-s', join(dir, 'msg.sig')], {
					env,
					stdin: Bun.file(join(dir, 'msg')),
					stdout: 'pipe',
					stderr: 'pipe'
				});
				expect({ key: key.typeLabel, code: await check.exited }).toEqual({ key: key.typeLabel, code: 0 });
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		}
	});

	test('signatures from ssh2 clients verify too', async () => {
		const data = Buffer.from('clopen agent test');
		for (const key of created.filter((k) => !k.keyType.startsWith('ecdsa'))) {
			const pub = utils.parseKey(key.publicKey) as ParsedKey;
			const hash = pub.type === 'ssh-rsa' ? 'sha256' : undefined;
			const signature = await new Promise<Buffer>((resolve, reject) =>
				agentClient().sign(pub, data, hash ? { hash } : {}, (error, sig) => (error || !sig ? reject(error) : resolve(sig)))
			);
			expect(pub.verify(data, signature, hash)).toBe(true);
		}
	});

	test('OpenSSH ssh-add sees the stored keys', async () => {
		if (!hasTool('ssh-add')) return;
		const proc = Bun.spawn(['ssh-add', '-l'], {
			env: { ...process.env, ...sshAgent.env() },
			stdout: 'pipe',
			stderr: 'pipe'
		});
		const out = await new Response(proc.stdout).text();
		await proc.exited;
		for (const key of created) expect(out).toContain(key.fingerprintSha256);
	});

	test('a key switched off for terminals is no longer offered', async () => {
		const target = created[0]!;
		await sshKeyService.update(target.id, { agentEnabled: false });
		const keys = await new Promise<ParsedKey[]>((resolve, reject) =>
			agentClient().getIdentities((error, list) => (error ? reject(error) : resolve((list ?? []) as ParsedKey[])))
		);
		expect(keys.some((k) => k.comment === target.label)).toBe(false);
		await sshKeyService.update(target.id, { agentEnabled: true });
	});
});

describe('commit signing with a stored key', () => {
	test('git signs the commit with the key file', async () => {
		if (!hasTool('git') || !hasTool('ssh-keygen')) return;
		const key = created[0]!;
		const env = {
			...process.env,
			...buildGitIdentityEnv({ id: 'sign-test', name: 'Ada', email: 'ada@example.com', signingKeyPath: keyFilePath(key.id) })
		} as Record<string, string>;
		const run = async (args: string[]) => {
			const proc = Bun.spawn(['git', ...args], { cwd: repoDir, env, stdout: 'pipe', stderr: 'pipe' });
			const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
			return { stdout, stderr, code: await proc.exited };
		};
		await run(['init', '-q', '.']);
		const commit = await run(['commit', '--allow-empty', '-q', '-m', 'signed']);
		expect(commit.stderr).toBe('');
		expect(commit.code).toBe(0);
		const raw = await run(['cat-file', 'commit', 'HEAD']);
		expect(raw.stdout).toContain('-----BEGIN SSH SIGNATURE-----');
	});
});

/**
 * Key material: generating, reading a pasted key, and the files `ssh` needs.
 *
 * Generation and parsing go through ssh2, so no `ssh-keygen` is needed and the
 * private key comes out in OpenSSH's own format, which `ssh`, `git` and
 * `ssh-keygen -Y sign` all read.
 *
 * `ssh -i` and commit signing take a PATH, so every stored key is also written
 * to `~/.clopen/ssh-keys/<id>/id_key` (0600) for as long as it exists.
 */

import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { utils, type ParsedKey } from 'ssh2';
import { getClopenDir } from '$backend/utils/paths';
import { debug } from '$shared/utils/logger';
import type { SshKeyType } from '$shared/types/ssh-keys';
import { md5Fingerprint, parsePublicKeyLine, sha256Fingerprint } from './format';

export function keysRoot(): string {
	return join(getClopenDir(), 'ssh-keys');
}

export function keyDir(id: string): string {
	return join(keysRoot(), id);
}

/** Private key file for `ssh -i` and `user.signingkey`. */
export function keyFilePath(id: string): string {
	return join(keyDir(id), 'id_key');
}

export interface PublicParts {
	keyType: string;
	publicKey: string;
	comment: string;
	fingerprintSha256: string;
	fingerprintMd5: string;
}

export function publicPartsOf(publicLine: string): PublicParts | null {
	const parsed = parsePublicKeyLine(publicLine);
	if (!parsed) return null;
	return {
		keyType: parsed.type,
		publicKey: `${parsed.type} ${parsed.blob}${parsed.comment ? ` ${parsed.comment}` : ''}`,
		comment: parsed.comment,
		fingerprintSha256: sha256Fingerprint(parsed.blob),
		fingerprintMd5: md5Fingerprint(parsed.blob)
	};
}

/** Generate a keypair. Generated keys carry no passphrase: Clopen uses them unattended. */
export function generateKeyPair(type: SshKeyType, comment: string, bits?: number): { privateKey: string; publicKey: string } {
	const pair =
		type === 'rsa'
			? utils.generateKeyPairSync('rsa', { bits: bits === 3072 ? 3072 : 4096, comment })
			: type === 'ecdsa'
				? utils.generateKeyPairSync('ecdsa', { bits: 256, comment })
				: utils.generateKeyPairSync('ed25519', { comment });
	return { privateKey: pair.private, publicKey: pair.public.trim() };
}

/** Parse a private key, or throw a message the user can act on. */
export function parsePrivateKey(privateKey: string, passphrase?: string | null): ParsedKey {
	const text = privateKey.trim();
	if (!text) throw new Error('Paste a private key');
	if (/^(ssh-|ecdsa-)/.test(text)) {
		throw new Error('That is a public key. Paste the private key (the file without .pub)');
	}
	const parsed = utils.parseKey(`${text}\n`, passphrase || undefined);
	if (parsed instanceof Error) {
		const message = parsed.message;
		if (/encrypted/i.test(message) && /no passphrase/i.test(message)) {
			throw new Error('This key is protected by a passphrase. Enter it to import the key');
		}
		if (/bad decrypt|integrity check|wrong passphrase/i.test(message)) {
			throw new Error('The passphrase is not right for this key');
		}
		if (text.includes('BEGIN PRIVATE KEY')) {
			throw new Error(
				'This is a PKCS8 key, which cannot be read here. Convert it first: ssh-keygen -p -f <file> (keeps the key, rewrites it in OpenSSH format)'
			);
		}
		throw new Error(`Not a usable private key: ${message}`);
	}
	const key = Array.isArray(parsed) ? parsed[0] : parsed;
	if (!key || !key.isPrivateKey()) throw new Error('Not a private key');
	return key as ParsedKey;
}

/** `type base64 comment` for a parsed key. */
export function publicLineOf(key: ParsedKey, comment?: string): string {
	const blob = key.getPublicSSH().toString('base64');
	const note = (comment ?? key.comment ?? '').trim();
	return `${key.type} ${blob}${note ? ` ${note}` : ''}`;
}

/** Write the private and public files. Returns false when strict permissions could not be set. */
export async function writeKeyFiles(id: string, privateKey: string, publicKey: string): Promise<boolean> {
	const dir = keyDir(id);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const path = keyFilePath(id);
	// OpenSSH rejects a key without its trailing newline as malformed.
	await writeFile(path, privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`, { mode: 0o600 });
	if (publicKey) await writeFile(`${path}.pub`, `${publicKey}\n`, { mode: 0o644 });
	try {
		await chmod(path, 0o600);
		return process.platform !== 'win32';
	} catch (error) {
		debug.warn('ssh', `Could not tighten permissions on ${path}:`, error);
		return false;
	}
}

export async function removeKeyFiles(id: string): Promise<void> {
	await rm(keyDir(id), { recursive: true, force: true }).catch((error) => {
		debug.warn('ssh', `Could not remove key files for ${id}:`, error);
	});
}

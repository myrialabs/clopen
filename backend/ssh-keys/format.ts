/**
 * Pure helpers for OpenSSH public keys: parsing a `type base64 comment` line,
 * the two fingerprints hosts show, and a readable key-type label.
 *
 * No subprocess and no ssh2 here, so the migration and the tests can use them.
 */

import { createHash } from 'node:crypto';

export interface ParsedPublicKey {
	/** Wire type, e.g. `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256`. */
	type: string;
	/** The base64 key blob. */
	blob: string;
	comment: string;
}

/** Parse one `authorized_keys`-style line, or null when it is not one. */
export function parsePublicKeyLine(line: string): ParsedPublicKey | null {
	const parts = line.trim().split(/\s+/);
	if (parts.length < 2) return null;
	const [type, blob, ...rest] = parts as [string, string, ...string[]];
	if (!/^(ssh-|ecdsa-|sk-)/.test(type)) return null;
	if (!/^[A-Za-z0-9+/]+=*$/.test(blob)) return null;
	const decoded = Buffer.from(blob, 'base64');
	// The blob starts with its own type string; a mismatch means a mangled paste.
	if (decoded.length < 4) return null;
	const nameLength = decoded.readUInt32BE(0);
	if (decoded.subarray(4, 4 + nameLength).toString() !== type) return null;
	return { type, blob, comment: rest.join(' ') };
}

/** `SHA256:…` — what GitHub and `ssh-keygen -l` show today. */
export function sha256Fingerprint(blob: string): string {
	const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64');
	return `SHA256:${digest.replace(/=+$/, '')}`;
}

/** `aa:bb:…` — the older MD5 form some hosts and dashboards still print. */
export function md5Fingerprint(blob: string): string {
	const hex = createHash('md5').update(Buffer.from(blob, 'base64')).digest('hex');
	return hex.match(/../g)!.join(':');
}

/** RSA modulus size in bits, read from the blob. Null for other key types. */
export function rsaBits(blob: string): number | null {
	const buf = Buffer.from(blob, 'base64');
	let offset = 0;
	const readString = (): Buffer | null => {
		if (offset + 4 > buf.length) return null;
		const length = buf.readUInt32BE(offset);
		offset += 4;
		if (offset + length > buf.length) return null;
		const value = buf.subarray(offset, offset + length);
		offset += length;
		return value;
	};
	if (readString()?.toString() !== 'ssh-rsa') return null;
	if (!readString()) return null; // exponent
	const modulus = readString();
	if (!modulus) return null;
	// mpint: a leading zero byte only keeps the sign positive.
	const significant = modulus[0] === 0 ? modulus.subarray(1) : modulus;
	return significant.length * 8;
}

/** Short label for the UI: `ED25519`, `RSA 4096`, `ECDSA P-256`. */
export function keyTypeLabel(type: string, blob?: string): string {
	if (type === 'ssh-ed25519') return 'ED25519';
	if (type === 'sk-ssh-ed25519@openssh.com') return 'ED25519-SK';
	if (type === 'ssh-rsa') {
		const bits = blob ? rsaBits(blob) : null;
		return bits ? `RSA ${bits}` : 'RSA';
	}
	const ecdsa = /^ecdsa-sha2-nistp(\d+)$/.exec(type);
	if (ecdsa) return `ECDSA P-${ecdsa[1]}`;
	if (type.startsWith('sk-ecdsa')) return 'ECDSA-SK';
	return type.toUpperCase();
}

/** The `type base64` part only, for comparing keys regardless of comment. */
export function keyIdentity(line: string): string | null {
	const parsed = parsePublicKeyLine(line);
	return parsed ? `${parsed.type} ${parsed.blob}` : null;
}

/** A file-name-safe slug, for `~/.ssh/id_ed25519_<slug>`. */
export function slugify(label: string): string {
	return (
		label
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '_')
			.replace(/^_+|_+$/g, '')
			.slice(0, 40) || 'key'
	);
}

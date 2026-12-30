/** A passkey in place of a forgotten password, signed by a real key, for an account this test makes and removes. */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { getDatabase, initializeDatabase } from '../database';
import { authQueries } from '../database/queries';
import { confirmOptions, confirmWithPasskey, loginOptions, verifyPasskeyLogin } from './passkeys';
import { COSE_EDDSA, toBase64Url } from './webauthn';

const RP_ID = 'clopen.example.com';
const TOUCHED = 0x01;
const VERIFIED = 0x05;
const userId = `user-passkey-${crypto.randomUUID()}`;
const credentialId = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
let pair: CryptoKeyPair;

const sha256 = async (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const utf8 = (text: string) => new TextEncoder().encode(text);

async function sign(challenge: string, flags: number) {
	const client = utf8(JSON.stringify({ type: 'webauthn.get', challenge, origin: `https://${RP_ID}`, crossOrigin: false }));
	const data = new Uint8Array([...(await sha256(utf8(RP_ID))), flags, 0, 0, 0, 0]);
	const signature = await crypto.subtle.sign('Ed25519', pair.privateKey, new Uint8Array([...data, ...(await sha256(client))]));
	return {
		credentialId,
		clientDataJSON: toBase64Url(client),
		authenticatorData: toBase64Url(data),
		signature: toBase64Url(new Uint8Array(signature))
	};
}

beforeAll(async () => {
	await initializeDatabase();
	pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
	const created_at = new Date().toISOString();
	authQueries.createUser({ id: userId, name: 'Test', color: '#000', avatar: 'T', personal_access_token_hash: '', created_at });
	authQueries.createPasskey({
		id: `passkey-${crypto.randomUUID()}`, user_id: userId, credential_id: credentialId,
		public_key: JSON.stringify(await crypto.subtle.exportKey('jwk', pair.publicKey)), algorithm: COSE_EDDSA,
		sign_count: 0, transports: null, name: 'Test', rp_id: RP_ID, created_at, last_used_at: null
	});
});

afterAll(() => {
	getDatabase().prepare('DELETE FROM passkeys WHERE user_id = ?').run(userId);
	getDatabase().prepare('DELETE FROM users WHERE id = ?').run(userId);
});

describe('confirming with a passkey', () => {
	test('works once, when the passkey checked who is there', async () => {
		const answer = await sign(confirmOptions(userId, RP_ID).challenge, VERIFIED);
		await confirmWithPasskey(userId, answer);
		await expect(confirmWithPasskey(userId, answer)).rejects.toThrow();
	});

	test('refuses one that was only touched, though it may sign in', async () => {
		await expect(confirmWithPasskey(userId, await sign(confirmOptions(userId, RP_ID).challenge, TOUCHED))).rejects.toThrow(/did not check/);
		expect(await verifyPasskeyLogin(await sign(loginOptions(RP_ID).challenge, TOUCHED))).toEqual({ userId, userVerified: false });
	});

	test('a sign-in answer does not confirm, a confirmation does not sign in, and neither serves another account', async () => {
		await expect(confirmWithPasskey(userId, await sign(loginOptions(RP_ID).challenge, VERIFIED))).rejects.toThrow();
		await expect(verifyPasskeyLogin(await sign(confirmOptions(userId, RP_ID).challenge, VERIFIED))).rejects.toThrow();
		await expect(confirmWithPasskey('someone-else', await sign(confirmOptions('someone-else', RP_ID).challenge, VERIFIED))).rejects.toThrow(/not registered/);
	});
});

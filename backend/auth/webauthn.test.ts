/**
 * Passkey verification against a software authenticator: real key pairs,
 * real CBOR, real signatures — built the way an authenticator builds them, so
 * the checks run on the same bytes a browser would send.
 */

import { describe, it, expect } from 'bun:test';
import {
	COSE_EDDSA,
	COSE_ES256,
	COSE_RS256,
	decodeCbor,
	derToRawEcdsa,
	toBase64Url,
	verifyAuthentication,
	verifyRegistration,
	type StoredCredential
} from './webauthn';

// ─── a tiny CBOR encoder (test side only) ───

type Encodable = number | string | Uint8Array | Map<Encodable, Encodable> | Encodable[];

function head(major: number, length: number): number[] {
	if (length < 24) return [(major << 5) | length];
	if (length < 256) return [(major << 5) | 24, length];
	if (length < 65536) return [(major << 5) | 25, length >> 8, length & 0xff];
	return [(major << 5) | 26, (length >>> 24) & 0xff, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff];
}

function encode(value: Encodable): number[] {
	if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
	if (typeof value === 'string') {
		const bytes = new TextEncoder().encode(value);
		return [...head(3, bytes.length), ...bytes];
	}
	if (value instanceof Uint8Array) return [...head(2, value.length), ...value];
	if (Array.isArray(value)) return [...head(4, value.length), ...value.flatMap(encode)];
	return [...head(5, value.size), ...[...value].flatMap(([k, v]) => [...encode(k), ...encode(v)])];
}

const cbor = (value: Encodable) => new Uint8Array(encode(value));
const b64 = (value: string) => new Uint8Array(Buffer.from(value, 'base64url'));
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));

/** Raw r||s → DER, the way authenticators send ECDSA signatures. */
function rawToDer(raw: Uint8Array): Uint8Array {
	const integer = (bytes: Uint8Array) => {
		let start = 0;
		while (start < bytes.length - 1 && bytes[start] === 0) start++;
		let value = bytes.subarray(start);
		if (value[0] & 0x80) value = new Uint8Array([0, ...value]);
		return [0x02, value.length, ...value];
	};
	const body = [...integer(raw.subarray(0, 32)), ...integer(raw.subarray(32))];
	return new Uint8Array([0x30, body.length, ...body]);
}

type Algorithm = 'ES256' | 'RS256' | 'EdDSA';

/** A software authenticator holding one credential. */
async function authenticator(algorithm: Algorithm) {
	const params = algorithm === 'ES256'
		? { name: 'ECDSA', namedCurve: 'P-256' }
		: algorithm === 'RS256'
			? { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }
			: { name: 'Ed25519' };
	const pair = await crypto.subtle.generateKey(params as AlgorithmIdentifier, true, ['sign', 'verify']) as CryptoKeyPair;
	const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
	const coseKey = algorithm === 'ES256'
		? new Map<Encodable, Encodable>([[1, 2], [3, COSE_ES256], [-1, 1], [-2, b64(jwk.x!)], [-3, b64(jwk.y!)]])
		: algorithm === 'RS256'
			? new Map<Encodable, Encodable>([[1, 3], [3, COSE_RS256], [-1, b64(jwk.n!)], [-2, b64(jwk.e!)]])
			: new Map<Encodable, Encodable>([[1, 1], [3, COSE_EDDSA], [-1, 6], [-2, b64(jwk.x!)]]);
	const credentialId = crypto.getRandomValues(new Uint8Array(16));
	let counter = 0;

	const authData = async (rpId: string, flags: number, attested: boolean) => {
		counter++;
		const parts = [...(await sha256(new TextEncoder().encode(rpId))), flags, 0, 0, 0, counter];
		if (attested) parts.push(...new Uint8Array(16), 0, credentialId.length, ...credentialId, ...cbor(coseKey));
		return new Uint8Array(parts);
	};
	const clientData = (type: string, challenge: string, origin: string) =>
		new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

	return {
		async register(challenge: string, origin: string, rpId = new URL(origin).hostname) {
			const attestationObject = cbor(new Map<Encodable, Encodable>([['fmt', 'none'], ['attStmt', new Map()], ['authData', await authData(rpId, 0x45, true)]]));
			return {
				clientDataJSON: toBase64Url(clientData('webauthn.create', challenge, origin)),
				attestationObject: toBase64Url(attestationObject)
			};
		},
		async signIn(challenge: string, origin: string, options: { rpId?: string; flags?: number; tamper?: boolean } = {}) {
			const data = await authData(options.rpId ?? new URL(origin).hostname, options.flags ?? 0x05, false);
			const client = clientData('webauthn.get', challenge, origin);
			const signed = new Uint8Array([...data, ...(await sha256(client))]);
			if (options.tamper) signed[0] ^= 1;
			const name = algorithm === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : algorithm === 'RS256' ? 'RSASSA-PKCS1-v1_5' : 'Ed25519';
			let signature: Uint8Array = new Uint8Array(await crypto.subtle.sign(name as AlgorithmIdentifier, pair.privateKey, signed));
			if (algorithm === 'ES256') signature = rawToDer(signature);
			return {
				credentialId: toBase64Url(credentialId),
				clientDataJSON: toBase64Url(client),
				authenticatorData: toBase64Url(data),
				signature: toBase64Url(signature)
			};
		},
		rewind() {
			counter = 0;
		}
	};
}

const ORIGIN = 'https://clopen.example.com';
const only = (expected: string) => (challenge: string) => challenge === expected;

describe('passkeys — register and sign in', () => {
	for (const algorithm of ['ES256', 'RS256', 'EdDSA'] as const) {
		it(`works end to end with ${algorithm}`, async () => {
			const device = await authenticator(algorithm);
			const registered = await verifyRegistration(await device.register('reg-1', ORIGIN), only('reg-1'));
			expect(registered.rpId).toBe('clopen.example.com');
			const stored: StoredCredential = { jwk: registered.jwk, algorithm: registered.algorithm, rpId: registered.rpId, signCount: registered.signCount };
			const result = await verifyAuthentication(await device.signIn('login-1', ORIGIN), stored, only('login-1'));
			expect(result.signCount).toBeGreaterThan(registered.signCount);
		});
	}

	it('works on localhost over http', async () => {
		const device = await authenticator('ES256');
		const registered = await verifyRegistration(await device.register('c', 'http://localhost:9141'), only('c'));
		expect(registered.rpId).toBe('localhost');
	});
});

describe('passkeys — refusals', () => {
	async function enrolled() {
		const device = await authenticator('ES256');
		const registered = await verifyRegistration(await device.register('reg', ORIGIN), only('reg'));
		const stored: StoredCredential = { jwk: registered.jwk, algorithm: registered.algorithm, rpId: registered.rpId, signCount: registered.signCount };
		return { device, stored };
	}

	it('rejects a challenge this server did not issue (or already used)', async () => {
		const { device, stored } = await enrolled();
		await expect(verifyAuthentication(await device.signIn('other', ORIGIN), stored, only('login'))).rejects.toThrow(/expired/);
	});

	it('rejects a tampered signature', async () => {
		const { device, stored } = await enrolled();
		await expect(verifyAuthentication(await device.signIn('login', ORIGIN, { tamper: true }), stored, only('login'))).rejects.toThrow(/signature/);
	});

	it('rejects a passkey used on another address of Clopen', async () => {
		const { device, stored } = await enrolled();
		await expect(verifyAuthentication(await device.signIn('login', 'https://other.example.com'), stored, only('login'))).rejects.toThrow(/another address/);
	});

	it('rejects authenticator data made for another RP ID', async () => {
		const { device, stored } = await enrolled();
		await expect(verifyAuthentication(await device.signIn('login', ORIGIN, { rpId: 'evil.example' }), stored, only('login'))).rejects.toThrow(/another site/);
	});

	it('rejects a response without user presence', async () => {
		const { device, stored } = await enrolled();
		await expect(verifyAuthentication(await device.signIn('login', ORIGIN, { flags: 0x04 }), stored, only('login'))).rejects.toThrow(/present/);
	});

	it('rejects plain http on a non-local address', async () => {
		const device = await authenticator('ES256');
		await expect(verifyRegistration(await device.register('c', 'http://192.168.1.5:9141'), only('c'))).rejects.toThrow(/secure/);
	});

	it('rejects a signature counter that went backwards (a cloned authenticator)', async () => {
		const { device, stored } = await enrolled();
		const first = await verifyAuthentication(await device.signIn('a', ORIGIN), stored, only('a'));
		device.rewind();
		await expect(verifyAuthentication(await device.signIn('b', ORIGIN), { ...stored, signCount: first.signCount }, only('b'))).rejects.toThrow(/copied/);
	});
});

describe('decoding helpers', () => {
	it('decodes nested CBOR', () => {
		const value = decodeCbor(cbor(new Map<Encodable, Encodable>([['a', [1, -2, 'x']], [3, new Uint8Array([9])]]))).value as Map<unknown, unknown>;
		expect(value.get('a')).toEqual([1, -2, 'x']);
		expect(value.get(3)).toEqual(new Uint8Array([9]));
	});

	it('rejects truncated CBOR', () => {
		expect(() => decodeCbor(new Uint8Array([0x45, 1, 2]))).toThrow();
	});

	it('converts DER signatures with and without leading zeros', () => {
		const raw = new Uint8Array(64);
		raw[0] = 0x80; // high bit set: DER pads with a zero byte
		raw[63] = 1;
		expect(derToRawEcdsa(rawToDer(raw))).toEqual(raw);
	});
});

/**
 * WebAuthn (passkeys) — the server side, on WebCrypto alone.
 *
 * Clopen asks for `attestation: 'none'`: it does not need to know which
 * authenticator made a passkey, only that the same one comes back. That keeps
 * the server side small — no attestation chains, no certificate parsing — so
 * it is written here instead of pulling in a library whose dozen transitive
 * dependencies a global Bun install would resolve at whatever versions are
 * current that day.
 *
 * What is verified:
 *
 * - **clientDataJSON**: the ceremony type, the challenge this server issued,
 *   and an origin the browser vouches for (https, or localhost). The browser
 *   only lets a page use an RP ID its own origin can claim, so the RP ID is the
 *   origin's hostname and a passkey for one host cannot be used on another.
 * - **authenticatorData**: the RP ID hash, user presence, the signature
 *   counter (a counter that goes backwards means a cloned authenticator).
 * - **signature** (sign-in): over `authenticatorData || SHA-256(clientDataJSON)`
 *   with the stored public key — ES256, RS256 or EdDSA.
 */

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL = 0x40;

export const COSE_ES256 = -7;
export const COSE_RS256 = -257;
export const COSE_EDDSA = -8;
/** Algorithms offered at registration, in preference order. */
export const SUPPORTED_ALGORITHMS = [COSE_ES256, COSE_EDDSA, COSE_RS256];

// ─── base64url ───

export function toBase64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString('base64url');
}

export function fromBase64Url(value: string): Uint8Array {
	return new Uint8Array(Buffer.from(value, 'base64url'));
}

// ─── Minimal CBOR (RFC 8949) decoder: what attestation objects and COSE keys use ───

type CborValue = number | bigint | string | boolean | null | undefined | Uint8Array | CborValue[] | Map<CborValue, CborValue>;

function readLength(bytes: Uint8Array, info: number, offset: number): { length: number; offset: number } {
	if (info < 24) return { length: info, offset };
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (info === 24) return { length: bytes[offset], offset: offset + 1 };
	if (info === 25) return { length: view.getUint16(offset), offset: offset + 2 };
	if (info === 26) return { length: view.getUint32(offset), offset: offset + 4 };
	if (info === 27) {
		const big = view.getBigUint64(offset);
		if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR length too large');
		return { length: Number(big), offset: offset + 8 };
	}
	throw new Error('Unsupported CBOR length encoding');
}

/** Decode one CBOR item at `offset`; returns it and where the next item starts. */
export function decodeCbor(bytes: Uint8Array, offset = 0, depth = 0): { value: CborValue; offset: number } {
	if (depth > 16) throw new Error('CBOR nested too deeply');
	if (offset >= bytes.length) throw new Error('CBOR truncated');
	const initial = bytes[offset];
	const major = initial >> 5;
	const info = initial & 0x1f;
	if (major === 7) {
		if (info === 20) return { value: false, offset: offset + 1 };
		if (info === 21) return { value: true, offset: offset + 1 };
		if (info === 22) return { value: null, offset: offset + 1 };
		if (info === 23) return { value: undefined, offset: offset + 1 };
		throw new Error('Unsupported CBOR simple value');
	}
	const { length, offset: start } = readLength(bytes, info, offset + 1);
	switch (major) {
		case 0:
			return { value: length, offset: start };
		case 1:
			return { value: -1 - length, offset: start };
		case 2:
			if (start + length > bytes.length) throw new Error('CBOR truncated');
			return { value: bytes.slice(start, start + length), offset: start + length };
		case 3:
			if (start + length > bytes.length) throw new Error('CBOR truncated');
			return { value: new TextDecoder().decode(bytes.subarray(start, start + length)), offset: start + length };
		case 4: {
			const items: CborValue[] = [];
			let next = start;
			for (let i = 0; i < length; i++) {
				const item = decodeCbor(bytes, next, depth + 1);
				items.push(item.value);
				next = item.offset;
			}
			return { value: items, offset: next };
		}
		case 5: {
			const map = new Map<CborValue, CborValue>();
			let next = start;
			for (let i = 0; i < length; i++) {
				const key = decodeCbor(bytes, next, depth + 1);
				const value = decodeCbor(bytes, key.offset, depth + 1);
				map.set(key.value, value.value);
				next = value.offset;
			}
			return { value: map, offset: next };
		}
		default:
			throw new Error('Unsupported CBOR major type');
	}
}

// ─── Authenticator data ───

export interface AuthenticatorData {
	rpIdHash: Uint8Array;
	flags: number;
	signCount: number;
	credentialId?: Uint8Array;
	credentialPublicKey?: Map<CborValue, CborValue>;
}

export function parseAuthenticatorData(bytes: Uint8Array): AuthenticatorData {
	if (bytes.length < 37) throw new Error('Authenticator data too short');
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const data: AuthenticatorData = {
		rpIdHash: bytes.slice(0, 32),
		flags: bytes[32],
		signCount: view.getUint32(33)
	};
	if (data.flags & FLAG_ATTESTED_CREDENTIAL) {
		let offset = 37 + 16; // aaguid
		const idLength = view.getUint16(offset);
		offset += 2;
		data.credentialId = bytes.slice(offset, offset + idLength);
		offset += idLength;
		const key = decodeCbor(bytes, offset);
		if (!(key.value instanceof Map)) throw new Error('Credential public key is not a COSE map');
		data.credentialPublicKey = key.value;
	}
	return data;
}

// ─── COSE key → JWK ───

export interface StoredKey {
	jwk: JsonWebKey;
	algorithm: number;
}

function bytesField(map: Map<CborValue, CborValue>, key: number): Uint8Array {
	const value = map.get(key);
	if (!(value instanceof Uint8Array)) throw new Error(`COSE key is missing ${key}`);
	return value;
}

export function coseToJwk(cose: Map<CborValue, CborValue>): StoredKey {
	const kty = cose.get(1);
	const algorithm = cose.get(3);
	if (typeof algorithm !== 'number') throw new Error('COSE key has no algorithm');
	if (kty === 2 && algorithm === COSE_ES256 && cose.get(-1) === 1) {
		return {
			algorithm,
			jwk: { kty: 'EC', crv: 'P-256', x: toBase64Url(bytesField(cose, -2)), y: toBase64Url(bytesField(cose, -3)) }
		};
	}
	if (kty === 3 && algorithm === COSE_RS256) {
		return {
			algorithm,
			jwk: { kty: 'RSA', n: toBase64Url(bytesField(cose, -1)), e: toBase64Url(bytesField(cose, -2)) }
		};
	}
	if (kty === 1 && algorithm === COSE_EDDSA && cose.get(-1) === 6) {
		return { algorithm, jwk: { kty: 'OKP', crv: 'Ed25519', x: toBase64Url(bytesField(cose, -2)) } };
	}
	throw new Error('This passkey uses an algorithm Clopen does not support');
}

// ─── Signatures ───

/** An ECDSA signature as authenticators send it (DER) → the raw r||s WebCrypto verifies. */
export function derToRawEcdsa(der: Uint8Array, size = 32): Uint8Array {
	let offset = 0;
	if (der[offset++] !== 0x30) throw new Error('Malformed ECDSA signature');
	if (der[offset] & 0x80) offset += (der[offset] & 0x7f) + 1;
	else offset += 1;
	const out = new Uint8Array(size * 2);
	for (let part = 0; part < 2; part++) {
		if (der[offset++] !== 0x02) throw new Error('Malformed ECDSA signature');
		let length = der[offset++];
		let value = der.subarray(offset, offset + length);
		offset += length;
		while (value.length > size && value[0] === 0) {
			value = value.subarray(1);
			length--;
		}
		if (value.length > size) throw new Error('Malformed ECDSA signature');
		out.set(value, part * size + (size - value.length));
	}
	return out;
}

/** WebCrypto wants bytes backed by a plain ArrayBuffer; ours always are. */
const bytesOf = (bytes: Uint8Array) => bytes as Uint8Array<ArrayBuffer>;

async function verifySignature(key: StoredKey, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
	if (key.algorithm === COSE_ES256) {
		const publicKey = await crypto.subtle.importKey('jwk', key.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
		return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, bytesOf(derToRawEcdsa(signature)), bytesOf(data));
	}
	if (key.algorithm === COSE_RS256) {
		const publicKey = await crypto.subtle.importKey('jwk', key.jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
		return crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, bytesOf(signature), bytesOf(data));
	}
	if (key.algorithm === COSE_EDDSA) {
		const publicKey = await crypto.subtle.importKey('jwk', key.jwk, { name: 'Ed25519' }, false, ['verify']);
		return crypto.subtle.verify('Ed25519', publicKey, bytesOf(signature), bytesOf(data));
	}
	return false;
}

// ─── Ceremonies ───

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', bytesOf(bytes)));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

interface ClientData {
	type: string;
	challenge: string;
	origin: string;
}

/**
 * Check clientDataJSON and return the RP ID it implies (the origin's
 * hostname). The origin must be secure — https, or localhost over http — which
 * is also all a browser allows WebAuthn on.
 */
function checkClientData(clientDataJSON: Uint8Array, type: string, isChallengeValid: (challenge: string) => boolean): { rpId: string; origin: string } {
	let clientData: ClientData;
	try {
		clientData = JSON.parse(new TextDecoder().decode(clientDataJSON)) as ClientData;
	} catch {
		throw new Error('Malformed client data');
	}
	if (clientData.type !== type) throw new Error('Unexpected WebAuthn ceremony');
	if (typeof clientData.challenge !== 'string' || !isChallengeValid(clientData.challenge)) {
		throw new Error('This sign-in request has expired — try again');
	}
	let url: URL;
	try {
		url = new URL(clientData.origin);
	} catch {
		throw new Error('Malformed origin');
	}
	const localhost = url.hostname === 'localhost' || url.hostname.endsWith('.localhost');
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localhost)) {
		throw new Error('Passkeys need a secure (https) address');
	}
	return { rpId: url.hostname, origin: url.origin };
}

export interface RegistrationResponse {
	clientDataJSON: string;
	attestationObject: string;
}

export interface VerifiedRegistration extends StoredKey {
	credentialId: string;
	signCount: number;
	rpId: string;
}

export async function verifyRegistration(
	response: RegistrationResponse,
	isChallengeValid: (challenge: string) => boolean
): Promise<VerifiedRegistration> {
	const { rpId } = checkClientData(fromBase64Url(response.clientDataJSON), 'webauthn.create', isChallengeValid);
	const attestation = decodeCbor(fromBase64Url(response.attestationObject)).value;
	if (!(attestation instanceof Map)) throw new Error('Malformed attestation');
	const authDataBytes = attestation.get('authData');
	if (!(authDataBytes instanceof Uint8Array)) throw new Error('Malformed attestation');
	const authData = parseAuthenticatorData(authDataBytes);
	if (!sameBytes(authData.rpIdHash, await sha256(new TextEncoder().encode(rpId)))) throw new Error('Passkey was made for another site');
	if (!(authData.flags & FLAG_USER_PRESENT)) throw new Error('The authenticator did not confirm you were present');
	if (!authData.credentialId || !authData.credentialPublicKey) throw new Error('No credential in the response');
	return {
		...coseToJwk(authData.credentialPublicKey),
		credentialId: toBase64Url(authData.credentialId),
		signCount: authData.signCount,
		rpId
	};
}

export interface AuthenticationResponse {
	credentialId: string;
	clientDataJSON: string;
	authenticatorData: string;
	signature: string;
}

export interface StoredCredential extends StoredKey {
	rpId: string;
	signCount: number;
}

/**
 * Verify a sign-in; resolves with the authenticator's new signature counter,
 * and whether it checked who was there (fingerprint, face, PIN) rather than
 * only that somebody touched it.
 */
export async function verifyAuthentication(
	response: AuthenticationResponse,
	credential: StoredCredential,
	isChallengeValid: (challenge: string) => boolean
): Promise<{ signCount: number; userVerified: boolean }> {
	const clientDataJSON = fromBase64Url(response.clientDataJSON);
	const { rpId } = checkClientData(clientDataJSON, 'webauthn.get', isChallengeValid);
	if (rpId !== credential.rpId) throw new Error('This passkey belongs to another address of Clopen');
	const authDataBytes = fromBase64Url(response.authenticatorData);
	const authData = parseAuthenticatorData(authDataBytes);
	if (!sameBytes(authData.rpIdHash, await sha256(new TextEncoder().encode(rpId)))) throw new Error('Passkey was made for another site');
	if (!(authData.flags & FLAG_USER_PRESENT)) throw new Error('The authenticator did not confirm you were present');
	const signed = new Uint8Array(authDataBytes.length + 32);
	signed.set(authDataBytes);
	signed.set(await sha256(clientDataJSON), authDataBytes.length);
	if (!(await verifySignature(credential, fromBase64Url(response.signature), signed))) {
		throw new Error('Passkey signature did not verify');
	}
	if (authData.signCount !== 0 && credential.signCount !== 0 && authData.signCount <= credential.signCount) {
		throw new Error('This passkey may have been copied — remove it and add it again');
	}
	return { signCount: authData.signCount, userVerified: (authData.flags & FLAG_USER_VERIFIED) !== 0 };
}

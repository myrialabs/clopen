/**
 * Passkeys — options, challenges and storage around backend/auth/webauthn.ts.
 *
 * Passkeys are discoverable (resident) credentials, so signing in needs no
 * name: the browser offers the passkeys it holds for this address. A passkey
 * belongs to the hostname it was made on (its RP ID) — one added at
 * `https://clopen.example.com` does not work at a tunnel URL, which is why the
 * password stays as the way in that always works.
 *
 * Challenges live in memory for five minutes and are single-use: a response
 * carrying one is accepted once, and a server restart simply makes the browser
 * ask again.
 */

import { authQueries, type DBPasskey } from '$backend/database/queries';
import {
	SUPPORTED_ALGORITHMS,
	toBase64Url,
	verifyAuthentication,
	verifyRegistration,
	type AuthenticationResponse,
	type RegistrationResponse
} from './webauthn';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** `confirm`: a signed-in owner proving who they are, never a way to sign in. */
type ChallengePurpose = 'register' | 'login' | 'confirm';
const challenges = new Map<string, { purpose: ChallengePurpose; userId?: string; expiresAt: number }>();

function issueChallenge(purpose: ChallengePurpose, userId?: string): string {
	const now = Date.now();
	for (const [key, entry] of challenges) if (entry.expiresAt < now) challenges.delete(key);
	const challenge = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
	challenges.set(challenge, { purpose, userId, expiresAt: now + CHALLENGE_TTL_MS });
	return challenge;
}

/** A one-shot check for verify*(): true once for a live challenge of this purpose (and user). */
function consumer(purpose: ChallengePurpose, userId?: string): (challenge: string) => boolean {
	return (challenge) => {
		const entry = challenges.get(challenge);
		challenges.delete(challenge);
		return !!entry && entry.purpose === purpose && entry.expiresAt >= Date.now() && (userId === undefined || entry.userId === userId);
	};
}

/** A hostname the browser can use as an RP ID (it re-checks against the page origin anyway). */
function checkRpId(rpId: string): string {
	const value = rpId.trim().toLowerCase();
	if (!/^[a-z0-9.-]+$/.test(value) || value.length > 253) throw new Error('This address cannot use passkeys');
	return value;
}

export interface PasskeyInfo {
	id: string;
	name: string;
	rpId: string;
	createdAt: string;
	lastUsedAt: string | null;
}

function toInfo(row: DBPasskey): PasskeyInfo {
	return { id: row.id, name: row.name, rpId: row.rp_id, createdAt: row.created_at, lastUsedAt: row.last_used_at };
}

export function listPasskeys(userId: string): PasskeyInfo[] {
	return authQueries.listPasskeys(userId).map(toInfo);
}

export function hasPasskeys(): boolean {
	return authQueries.countPasskeys() > 0;
}

/** Options for `navigator.credentials.create()`, JSON-encoded (binary fields base64url). */
export function registrationOptions(userId: string, rpId: string) {
	const id = checkRpId(rpId);
	return {
		challenge: issueChallenge('register', userId),
		rp: { id, name: 'Clopen' },
		user: { id: toBase64Url(new TextEncoder().encode(userId)), name: 'owner', displayName: 'Clopen owner' },
		pubKeyCredParams: SUPPORTED_ALGORITHMS.map((alg) => ({ type: 'public-key' as const, alg })),
		timeout: CHALLENGE_TTL_MS,
		attestation: 'none' as const,
		authenticatorSelection: { residentKey: 'required' as const, requireResidentKey: true, userVerification: 'preferred' as const },
		excludeCredentials: authQueries.listPasskeys(userId)
			.filter((p) => p.rp_id === id)
			.map((p) => ({ type: 'public-key' as const, id: p.credential_id }))
	};
}

export async function registerPasskey(userId: string, response: RegistrationResponse & { transports?: string[] }, name: string): Promise<PasskeyInfo> {
	const verified = await verifyRegistration(response, consumer('register', userId));
	if (authQueries.getPasskeyByCredentialId(verified.credentialId)) throw new Error('This passkey is already added');
	const row: DBPasskey = {
		id: `passkey-${crypto.randomUUID()}`,
		user_id: userId,
		credential_id: verified.credentialId,
		public_key: JSON.stringify(verified.jwk),
		algorithm: verified.algorithm,
		sign_count: verified.signCount,
		transports: response.transports ? JSON.stringify(response.transports.slice(0, 8)) : null,
		name: name.trim().slice(0, 80) || 'Passkey',
		rp_id: verified.rpId,
		created_at: new Date().toISOString(),
		last_used_at: null
	};
	authQueries.createPasskey(row);
	return toInfo(row);
}

/** Options for `navigator.credentials.get()` — no allow-list: the browser offers what it holds. */
export function loginOptions(rpId: string) {
	return {
		challenge: issueChallenge('login'),
		rpId: checkRpId(rpId),
		timeout: CHALLENGE_TTL_MS,
		userVerification: 'preferred' as const
	};
}

/** Verify a passkey sign-in; resolves with the user it belongs to and whether it counts as two factors on its own. */
export function verifyPasskeyLogin(response: AuthenticationResponse): Promise<{ userId: string; userVerified: boolean }> {
	return verifyAssertion(response, consumer('login'));
}

/** Options to confirm it is the owner. Unlike signing in, a fingerprint, face or PIN is a must. */
export function confirmOptions(userId: string, rpId: string) {
	return {
		challenge: issueChallenge('confirm', userId),
		rpId: checkRpId(rpId),
		timeout: CHALLENGE_TTL_MS,
		userVerification: 'required' as const
	};
}

/**
 * Accept a passkey in place of the current password. One that was only touched
 * is refused: whoever sits at an open browser could do that.
 */
export async function confirmWithPasskey(userId: string, response: AuthenticationResponse): Promise<void> {
	const verified = await verifyAssertion(response, consumer('confirm', userId));
	if (verified.userId !== userId) throw new Error('This passkey is not registered with this Clopen');
	if (!verified.userVerified) throw new Error('This passkey did not check your fingerprint, face or PIN, so it cannot be used here');
}

async function verifyAssertion(
	response: AuthenticationResponse,
	isChallengeValid: (challenge: string) => boolean
): Promise<{ userId: string; userVerified: boolean }> {
	const row = authQueries.getPasskeyByCredentialId(response.credentialId);
	if (!row) {
		throw new Error('This passkey is not registered with this Clopen');
	}
	const { signCount, userVerified } = await verifyAuthentication(
		response,
		{ jwk: JSON.parse(row.public_key) as JsonWebKey, algorithm: row.algorithm, rpId: row.rp_id, signCount: row.sign_count },
		isChallengeValid
	);
	authQueries.markPasskeyUsed(row.id, signCount);
	return { userId: row.user_id, userVerified };
}

export function deletePasskey(userId: string, passkeyId: string): boolean {
	return authQueries.deletePasskey(passkeyId, userId) > 0;
}

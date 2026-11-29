/**
 * Passkeys in the browser — the WebAuthn calls, with the binary fields
 * converted to and from the base64url strings the server speaks
 * (backend/auth/passkeys.ts).
 *
 * A passkey belongs to the address it was made on: the RP ID sent to the
 * server is this page's hostname, and the browser refuses any other.
 */

function toBuffer(value: string): ArrayBuffer {
	const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes.buffer;
}

function toBase64Url(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Whether this browser, on this page, can use passkeys at all. */
export function passkeysSupported(): boolean {
	return typeof window !== 'undefined' && window.isSecureContext && typeof window.PublicKeyCredential === 'function';
}

/** This page's RP ID — the hostname a passkey made here is tied to. */
export function currentRpId(): string {
	return window.location.hostname;
}

interface CreationOptionsJSON {
	challenge: string;
	rp: { id: string; name: string };
	user: { id: string; name: string; displayName: string };
	pubKeyCredParams: { type: 'public-key'; alg: number }[];
	timeout: number;
	attestation: AttestationConveyancePreference;
	authenticatorSelection: AuthenticatorSelectionCriteria;
	excludeCredentials: { type: 'public-key'; id: string }[];
}

interface RequestOptionsJSON {
	challenge: string;
	rpId: string;
	timeout: number;
	userVerification: UserVerificationRequirement;
}

/** Explain why the browser refused, in words a person can act on. */
function explain(error: unknown): Error {
	if (error instanceof DOMException) {
		if (error.name === 'NotAllowedError') return new Error('Cancelled, or no passkey was chosen.');
		if (error.name === 'InvalidStateError') return new Error('This device already has a passkey for Clopen.');
		if (error.name === 'SecurityError') return new Error('Passkeys need a secure (https) address.');
	}
	return error instanceof Error ? error : new Error('The passkey could not be used.');
}

/** Make a passkey with the server's options; returns what the server verifies. */
export async function createPasskey(options: CreationOptionsJSON) {
	let credential: PublicKeyCredential | null;
	try {
		credential = await navigator.credentials.create({
			publicKey: {
				...options,
				challenge: toBuffer(options.challenge),
				user: { ...options.user, id: toBuffer(options.user.id) },
				excludeCredentials: options.excludeCredentials.map((c) => ({ type: c.type, id: toBuffer(c.id) }))
			}
		}) as PublicKeyCredential | null;
	} catch (error) {
		throw explain(error);
	}
	if (!credential) throw new Error('No passkey was made.');
	const response = credential.response as AuthenticatorAttestationResponse;
	return {
		clientDataJSON: toBase64Url(response.clientDataJSON),
		attestationObject: toBase64Url(response.attestationObject),
		transports: typeof response.getTransports === 'function' ? response.getTransports() : undefined
	};
}

/** Sign in with a passkey the browser offers; returns what the server verifies. */
export async function usePasskey(options: RequestOptionsJSON) {
	let credential: PublicKeyCredential | null;
	try {
		credential = await navigator.credentials.get({
			publicKey: { ...options, challenge: toBuffer(options.challenge) }
		}) as PublicKeyCredential | null;
	} catch (error) {
		throw explain(error);
	}
	if (!credential) throw new Error('No passkey was chosen.');
	const response = credential.response as AuthenticatorAssertionResponse;
	return {
		credentialId: toBase64Url(credential.rawId),
		clientDataJSON: toBase64Url(response.clientDataJSON),
		authenticatorData: toBase64Url(response.authenticatorData),
		signature: toBase64Url(response.signature)
	};
}

/** A name for a new passkey, from what the browser says about this device. */
export function suggestPasskeyName(): string {
	const ua = navigator.userAgent;
	const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
		: /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'This device';
	const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
	return browser ? `${device} · ${browser}` : device;
}

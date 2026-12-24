/**
 * Token Generation & Hashing Utilities
 *
 * Token types:
 * - clp_ses_* — Session tokens (login sessions, 30 day expiry)
 * - clp_pat_* — Access tokens from before passwords. No longer made; one still signs in an
 *   install that has no password yet (auth-service.ts loginWithToken)
 * - clp_dev_* — Device-pairing codes (one-time, short TTL; Remote Access "Add a device")
 * - clp_fsh_* — File-share tokens (single-file download links, finite TTL)
 */

const SESSION_PREFIX = 'clp_ses_';
const PAT_PREFIX = 'clp_pat_';
const DEVICE_PREFIX = 'clp_dev_';
const FILE_SHARE_PREFIX = 'clp_fsh_';

function randomHex(bytes: number): string {
	const arr = new Uint8Array(bytes);
	crypto.getRandomValues(arr);
	return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** All token types use the same random length for consistency */
const TOKEN_BYTES = 24; // 48 hex chars

export function generateSessionToken(): string {
	return SESSION_PREFIX + randomHex(TOKEN_BYTES);
}

export function generateDeviceCode(): string {
	return DEVICE_PREFIX + randomHex(TOKEN_BYTES);
}

/** Single-file share token for "Share Link…" download links. */
export function generateFileShareToken(): string {
	return FILE_SHARE_PREFIX + randomHex(TOKEN_BYTES);
}

/**
 * SHA-256 hash a token string.
 * Uses Bun native CryptoHasher for performance.
 */
export function hashToken(token: string): string {
	const hasher = new Bun.CryptoHasher('sha256');
	hasher.update(token);
	return hasher.digest('hex');
}

/**
 * Determine token type from prefix
 */
export function getTokenType(token: string): 'session' | 'pat' | 'device' | 'file-share' | 'unknown' {
	if (token.startsWith(SESSION_PREFIX)) return 'session';
	if (token.startsWith(PAT_PREFIX)) return 'pat';
	if (token.startsWith(DEVICE_PREFIX)) return 'device';
	if (token.startsWith(FILE_SHARE_PREFIX)) return 'file-share';
	return 'unknown';
}

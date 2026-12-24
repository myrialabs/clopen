/**
 * Time-based one-time codes (RFC 6238) as every authenticator app speaks them:
 * HMAC-SHA1, six digits, a new code each 30 seconds. Pure — storage and rules
 * are in two-factor.ts.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

const STEP_SECONDS = 30;
const DIGITS = 6;
/** Steps accepted either side of now, for a phone whose clock is a little off. */
const DRIFT_STEPS = 1;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function toBase32(bytes: Uint8Array): string {
	let bits = 0;
	let value = 0;
	let out = '';
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			out += BASE32[(value >>> bits) & 31];
		}
		value &= (1 << bits) - 1;
	}
	if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
	return out;
}

export function fromBase32(text: string): Uint8Array {
	const out: number[] = [];
	let bits = 0;
	let value = 0;
	for (const char of text.toUpperCase().replace(/[\s=]/g, '')) {
		const index = BASE32.indexOf(char);
		if (index < 0) throw new Error('Not a base32 key');
		value = (value << 5) | index;
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			out.push((value >>> bits) & 255);
		}
		value &= (1 << bits) - 1;
	}
	return new Uint8Array(out);
}

export function generateTotpSecret(): string {
	return toBase32(randomBytes(20));
}

export function totpStep(now: number = Date.now()): number {
	return Math.floor(now / 1000 / STEP_SECONDS);
}

export function totpCode(secret: string, step: number): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(step));
	const digest = createHmac('sha1', fromBase32(secret)).update(counter).digest();
	const offset = digest[digest.length - 1] & 15;
	return String((digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** The time step `code` belongs to, or null when it is not valid now. */
export function matchTotp(secret: string, code: string, now: number = Date.now()): number | null {
	if (!/^\d{6}$/.test(code)) return null;
	const current = totpStep(now);
	for (let step = current - DRIFT_STEPS; step <= current + DRIFT_STEPS; step++) {
		if (timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code))) return step;
	}
	return null;
}

/** What the QR code holds. `account` tells several Clopens apart in the app. */
export function totpUri(secret: string, account: string): string {
	const label = encodeURIComponent(`Clopen:${account}`);
	return `otpauth://totp/${label}?secret=${secret}&issuer=Clopen&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}

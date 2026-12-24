/**
 * Two-step sign-in: a code from an authenticator app after the password.
 *
 * - **Turning it on** is two calls: `beginTwoFactor` makes a key and holds it
 *   in memory, `enableTwoFactor` stores it once a code proves the app has it.
 *   Nobody is ever asked for codes from an app that was not set up.
 * - **Signing in**: a right password earns a ticket, not a session. The ticket
 *   and a code together make the session. A ticket lives five minutes and
 *   five wrong codes; a restart drops it, and the password is asked again.
 * - **Backup codes** stand in for the app, once each. Only hashes are stored.
 *
 * Not asked for a code: a passkey that checked a fingerprint, face or PIN (two
 * factors already), a pairing link (made on a signed-in device), and a
 * recovery link (turns this off).
 */

import { randomBytes } from 'crypto';
import { authSecurityQueries } from '$backend/database/queries';
import { hashToken } from './tokens';
import { generateTotpSecret, matchTotp, totpUri } from './totp';

const SETUP_TTL_MS = 10 * 60 * 1000;
const TICKET_TTL_MS = 5 * 60 * 1000;
const TICKET_ATTEMPTS = 5;
const MAX_TICKETS = 100;
const BACKUP_CODE_COUNT = 10;
/** No 0/O, 1/I/L: these are read off paper. */
const BACKUP_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export type TwoFactorSource = 'password' | 'passkey';

interface Ticket {
	userId: string;
	source: TwoFactorSource;
	expiresAt: number;
	attemptsLeft: number;
}

const pendingSetups = new Map<string, { secret: string; expiresAt: number }>();
const tickets = new Map<string, Ticket>();

/** The sign-in must start over: the ticket is gone. The client looks for "Sign in again". */
export class TicketEndedError extends Error {
	constructor(message: string, readonly guessedOut: Ticket | null = null) {
		super(message);
	}
}

export interface TwoFactorStatus {
	enabled: boolean;
	enabledAt: string | null;
	backupCodesLeft: number;
}

export function twoFactorStatus(userId: string): TwoFactorStatus {
	const row = authSecurityQueries.get(userId);
	// Judged by the date, not the key: a key that cannot be opened (a data folder
	// moved without its secret.key) must not quietly turn this off.
	if (!row?.totp_enabled_at) return { enabled: false, enabledAt: null, backupCodesLeft: 0 };
	return { enabled: true, enabledAt: row.totp_enabled_at, backupCodesLeft: (JSON.parse(row.backup_codes) as string[]).length };
}

export function isTwoFactorOn(userId: string): boolean {
	return twoFactorStatus(userId).enabled;
}

/** A new key for the authenticator app, not in force until `enableTwoFactor`. */
export function beginTwoFactor(userId: string, account: string): { secret: string; uri: string } {
	if (isTwoFactorOn(userId)) throw new Error('Two-step sign-in is already on');
	const secret = generateTotpSecret();
	pendingSetups.set(userId, { secret, expiresAt: Date.now() + SETUP_TTL_MS });
	return { secret, uri: totpUri(secret, account) };
}

/** Turn it on, given a code from the app. Returns the backup codes — shown once. */
export function enableTwoFactor(userId: string, code: string): string[] {
	const pending = pendingSetups.get(userId);
	if (!pending || pending.expiresAt < Date.now()) {
		pendingSetups.delete(userId);
		throw new Error('This took too long. Start again.');
	}
	const step = matchTotp(pending.secret, normalize(code));
	if (step === null) throw new Error('That code is not right. Check the clock on your phone and try the next one.');
	const codes = generateBackupCodes();
	authSecurityQueries.enableTotp(userId, pending.secret, step, codes.map(hashBackupCode));
	pendingSetups.delete(userId);
	return codes;
}

export function disableTwoFactor(userId: string, code: string): void {
	requireCode(userId, code);
	authSecurityQueries.disableTotp(userId);
}

/** New backup codes; the old ones stop working. */
export function renewBackupCodes(userId: string, code: string): string[] {
	requireCode(userId, code);
	const codes = generateBackupCodes();
	authSecurityQueries.setBackupCodes(userId, codes.map(hashBackupCode));
	return codes;
}

/** The first step passed: a ticket to bring back with a code. */
export function issueTicket(userId: string, source: TwoFactorSource): string {
	const now = Date.now();
	for (const [key, ticket] of tickets) if (ticket.expiresAt < now) tickets.delete(key);
	// Oldest first: a Map keeps insertion order.
	while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value!);
	const id = randomBytes(32).toString('base64url');
	tickets.set(id, { userId, source, expiresAt: now + TICKET_TTL_MS, attemptsLeft: TICKET_ATTEMPTS });
	return id;
}

/** The second step. Resolves the ticket to who signs in; throws on a wrong code. */
export function redeemTicket(id: string, code: string): { userId: string; source: TwoFactorSource; usedBackupCode: boolean } {
	const ticket = tickets.get(id);
	if (!ticket || ticket.expiresAt < Date.now()) {
		tickets.delete(id);
		throw new TicketEndedError('This took too long. Sign in again.');
	}
	const used = useCode(ticket.userId, code);
	if (!used) {
		ticket.attemptsLeft -= 1;
		if (ticket.attemptsLeft <= 0) {
			tickets.delete(id);
			throw new TicketEndedError('Too many wrong codes. Sign in again.', ticket);
		}
		throw new Error('That code is not right');
	}
	tickets.delete(id);
	return { userId: ticket.userId, source: ticket.source, usedBackupCode: used === 'backup' };
}

/** Check and spend a code; throws when it is wrong. Also proves who someone is in place of the password. */
export function requireCode(userId: string, code: string): void {
	if (!isTwoFactorOn(userId)) throw new Error('Two-step sign-in is off');
	if (!useCode(userId, code)) throw new Error('That code is not right');
}

/** Accept an app code or a backup code, spending it. */
function useCode(userId: string, input: string): 'app' | 'backup' | null {
	const row = authSecurityQueries.get(userId);
	if (!row?.totp_enabled_at) return null;
	const code = normalize(input);

	const step = row.totp_secret ? matchTotp(row.totp_secret, code) : null;
	if (step !== null) return authSecurityQueries.useTotpStep(userId, step) ? 'app' : null;

	const hashes = JSON.parse(row.backup_codes) as string[];
	const hash = hashBackupCode(code);
	if (!hashes.includes(hash)) return null;
	authSecurityQueries.setBackupCodes(userId, hashes.filter((entry) => entry !== hash));
	return 'backup';
}

function normalize(code: string): string {
	return code.replace(/[\s-]/g, '').toUpperCase();
}

function hashBackupCode(code: string): string {
	return hashToken(`clopen-backup:${normalize(code)}`);
}

function generateBackupCodes(): string[] {
	return Array.from({ length: BACKUP_CODE_COUNT }, () => {
		let code = '';
		while (code.length < 10) {
			// Drop bytes past the last whole multiple, so every character is equally likely.
			const byte = randomBytes(1)[0];
			if (byte < 256 - (256 % BACKUP_ALPHABET.length)) code += BACKUP_ALPHABET[byte % BACKUP_ALPHABET.length];
		}
		return `${code.slice(0, 5)}-${code.slice(5)}`;
	});
}

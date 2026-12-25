/** Two-step sign-in against the test database; each test makes its own account and removes it. */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';

import { getDatabase, initializeDatabase } from '../database';
import { authQueries, authSecurityQueries } from '../database/queries';
import { fromBase32, matchTotp, toBase32, totpCode, totpStep } from './totp';
import {
	beginTwoFactor,
	disableTwoFactor,
	enableTwoFactor,
	isTwoFactorOn,
	issueTicket,
	redeemTicket,
	renewBackupCodes,
	TicketEndedError,
	twoFactorStatus
} from './two-factor';

const RFC_SECRET = toBase32(new TextEncoder().encode('12345678901234567890'));
let userId = '';

beforeAll(async () => {
	await initializeDatabase();
});

beforeEach(() => {
	userId = `user-2fa-${crypto.randomUUID()}`;
	authQueries.createUser({ id: userId, name: 'Test', color: '#000', avatar: 'T', personal_access_token_hash: '', created_at: new Date().toISOString() });
});

afterEach(() => {
	getDatabase().prepare('DELETE FROM auth_security WHERE user_id = ?').run(userId);
	getDatabase().prepare('DELETE FROM users WHERE id = ?').run(userId);
});

/** Turn it on with the previous step's code, leaving the current one unspent. */
function turnOn(): { secret: string; backupCodes: string[] } {
	const { secret } = beginTwoFactor(userId, 'localhost');
	return { secret, backupCodes: enableTwoFactor(userId, totpCode(secret, totpStep() - 1)) };
}

describe('codes', () => {
	test('match the RFC 6238 vectors', () => {
		for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']] as const) {
			expect(totpCode(RFC_SECRET, totpStep(seconds * 1000))).toBe(code);
		}
	});

	test('base32 goes both ways', () => {
		const bytes = crypto.getRandomValues(new Uint8Array(20));
		expect(fromBase32(toBase32(bytes))).toEqual(bytes);
	});

	test('are accepted one step either side of now, and no further', () => {
		const now = 1_700_000_000_000;
		const step = totpStep(now);
		for (const offset of [-1, 0, 1]) expect(matchTotp(RFC_SECRET, totpCode(RFC_SECRET, step + offset), now)).toBe(step + offset);
		for (const offset of [-2, 2]) expect(matchTotp(RFC_SECRET, totpCode(RFC_SECRET, step + offset), now)).toBeNull();
	});
});

describe('turning it on and off', () => {
	test('a key does nothing until a code confirms it', () => {
		const { secret } = beginTwoFactor(userId, 'localhost');
		expect(() => enableTwoFactor(userId, 'abcdef')).toThrow(/not right/);
		expect(isTwoFactorOn(userId)).toBe(false);
		expect(enableTwoFactor(userId, totpCode(secret, totpStep()))).toHaveLength(10);
		expect(isTwoFactorOn(userId)).toBe(true);
	});

	test('the key is sealed in the database and backup codes are hashed', () => {
		const { secret, backupCodes } = turnOn();
		const raw = getDatabase().prepare('SELECT * FROM auth_security WHERE user_id = ?').get(userId) as { totp_secret: string; backup_codes: string };
		expect(raw.totp_secret).toStartWith('clpsec:');
		expect(raw.totp_secret).not.toContain(secret);
		expect(raw.backup_codes).not.toContain(backupCodes[0]);
	});

	test('a key that cannot be opened keeps it on, and backup codes still work', () => {
		const { backupCodes } = turnOn();
		getDatabase().prepare('UPDATE auth_security SET totp_secret = ? WHERE user_id = ?').run('clpsec:v1:00000000:AAAA', userId);
		expect(isTwoFactorOn(userId)).toBe(true);
		expect(redeemTicket(issueTicket(userId, 'password'), backupCodes[0]).usedBackupCode).toBe(true);
	});

	test('turning it off needs a code', () => {
		const { secret } = turnOn();
		expect(() => disableTwoFactor(userId, 'nope')).toThrow(/not right/);
		expect(isTwoFactorOn(userId)).toBe(true);
		disableTwoFactor(userId, totpCode(secret, totpStep()));
		expect(isTwoFactorOn(userId)).toBe(false);
	});

	test('recovery turns it off', () => {
		turnOn();
		authSecurityQueries.clear(userId);
		expect(isTwoFactorOn(userId)).toBe(false);
	});
});

describe('signing in', () => {
	test('a ticket and a code work once each', () => {
		const { secret } = turnOn();
		const code = totpCode(secret, totpStep());
		const ticket = issueTicket(userId, 'password');
		expect(redeemTicket(ticket, `${code.slice(0, 3)} ${code.slice(3)}`)).toEqual({ userId, source: 'password', usedBackupCode: false });
		expect(() => redeemTicket(ticket, code)).toThrow(TicketEndedError);
		expect(() => redeemTicket(issueTicket(userId, 'password'), code)).toThrow(/not right/);
	});

	test('the code that turned it on does not also sign in', () => {
		const { secret } = beginTwoFactor(userId, 'localhost');
		const code = totpCode(secret, totpStep());
		enableTwoFactor(userId, code);
		expect(() => redeemTicket(issueTicket(userId, 'password'), code)).toThrow(/not right/);
	});

	test('five wrong codes end the ticket, even for the right code after', () => {
		const { secret } = turnOn();
		const ticket = issueTicket(userId, 'password');
		for (let i = 0; i < 4; i++) expect(() => redeemTicket(ticket, 'wrong')).toThrow(/not right/);
		expect(() => redeemTicket(ticket, 'wrong')).toThrow(/Too many wrong codes/);
		expect(() => redeemTicket(ticket, totpCode(secret, totpStep()))).toThrow(TicketEndedError);
	});

	test('a backup code works once, however it is typed; new ones replace the old', () => {
		const { secret, backupCodes } = turnOn();
		expect(redeemTicket(issueTicket(userId, 'password'), backupCodes[0].toLowerCase().replace('-', ' ')).usedBackupCode).toBe(true);
		expect(() => redeemTicket(issueTicket(userId, 'password'), backupCodes[0])).toThrow(/not right/);
		expect(twoFactorStatus(userId).backupCodesLeft).toBe(9);
		const renewed = renewBackupCodes(userId, totpCode(secret, totpStep()));
		expect(() => redeemTicket(issueTicket(userId, 'password'), backupCodes[1])).toThrow(/not right/);
		expect(redeemTicket(issueTicket(userId, 'password'), renewed[1]).usedBackupCode).toBe(true);
	});
});

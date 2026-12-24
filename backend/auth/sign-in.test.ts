/**
 * Password sign-in, sliding sessions and recovery links, against the test
 * database (~/.clopen-test). Each test starts from no owner, as a fresh
 * install does.
 */

import { describe, expect, test, beforeAll, beforeEach } from 'bun:test';

import {
	claimDeviceCode,
	createOwner,
	createRecoveryCode,
	checkOwnerPassword,
	issueSession,
	loginWithToken,
	ownerHasPassword,
	setPassword,
	touchSession
} from './auth-service';
import { isSetupCodeValid, getSetupCode, clearSetupCode } from './setup-code';
import { hashToken } from './tokens';
import { authQueries } from '../database/queries';
import { initializeDatabase, getDatabase } from '../database';

const loginWithPassword = async (password: string) => issueSession(await checkOwnerPassword(password), 'password');

const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
	await initializeDatabase();
});

beforeEach(() => {
	const db = getDatabase();
	db.exec('DELETE FROM auth_sessions');
	db.exec('DELETE FROM device_codes');
	db.exec('DELETE FROM passkeys');
	db.exec('DELETE FROM users');
});

describe('password', () => {
	test('setup creates the owner with a password and no access token', async () => {
		const result = await createOwner('correct horse');
		expect(ownerHasPassword()).toBe(true);
		expect(authQueries.getOwner()?.personal_access_token_hash).toBe('');
		expect(result.sessionToken.startsWith('clp_ses_')).toBe(true);
	});

	test('setup refuses a short password and creates nothing', async () => {
		await expect(createOwner('short')).rejects.toThrow(/8 characters/);
		expect(authQueries.getOwner()).toBeNull();
	});

	test('signs in with the right password only', async () => {
		await createOwner('correct horse');
		await expect(loginWithPassword('wrong horse')).rejects.toThrow('Wrong password');
		const result = await loginWithPassword('correct horse');
		expect(authQueries.getSessionById(authQueries.getSessionByTokenHash(result.tokenHash)!.id)?.source).toBe('password');
	});

	test('changing the password needs the current one', async () => {
		const owner = await createOwner('correct horse');
		await expect(setPassword(owner.user.id, 'battery staple', { currentPassword: 'nope' })).rejects.toThrow(/current password/);
		await setPassword(owner.user.id, 'battery staple', { currentPassword: 'correct horse' });
		await expect(loginWithPassword('correct horse')).rejects.toThrow();
		await loginWithPassword('battery staple');
	});

	test('a confirmed owner who forgot it needs no current one', async () => {
		const owner = await createOwner('correct horse');
		await setPassword(owner.user.id, 'battery staple', { confirmed: true });
		await loginWithPassword('battery staple');
	});

	test('an install without a password can set one without a current one', async () => {
		const owner = await createOwner('correct horse');
		authQueries.updateUser(owner.user.id, { password_hash: '' });
		expect(ownerHasPassword()).toBe(false);
		await setPassword(owner.user.id, 'battery staple', {});
		expect(ownerHasPassword()).toBe(true);
	});
});

describe('access tokens from before passwords', () => {
	test('sign in only while there is no password', async () => {
		const owner = await createOwner('correct horse');
		const token = `clp_pat_${'a'.repeat(48)}`;
		authQueries.updateUser(owner.user.id, { personal_access_token_hash: hashToken(token), password_hash: '' });
		expect(loginWithToken(token).user.id).toBe(owner.user.id);
		await setPassword(owner.user.id, 'battery staple', {});
		expect(() => loginWithToken(token)).toThrow(/Sign in with your password/);
	});
});

describe('sliding sessions', () => {
	test('a session past half its life is renewed when used; a fresh one is left alone', async () => {
		const owner = await createOwner('correct horse');
		const session = authQueries.getSessionByTokenHash(owner.tokenHash)!;
		expect(touchSession(session)).toBe(session.expires_at);

		const aging = new Date(Date.now() + 5 * DAY).toISOString();
		authQueries.extendSession(session.id, aging);
		const renewed = touchSession({ id: session.id, expires_at: aging });
		expect(new Date(renewed).getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
		expect(authQueries.getSessionById(session.id)?.expires_at).toBe(renewed);
	});

	test('signing in again with the session token renews it too', async () => {
		const owner = await createOwner('correct horse');
		const session = authQueries.getSessionByTokenHash(owner.tokenHash)!;
		authQueries.extendSession(session.id, new Date(Date.now() + DAY).toISOString());
		const result = loginWithToken(owner.sessionToken);
		expect(new Date(result.expiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
	});
});

describe('recovery links', () => {
	test('need an owner', () => {
		expect(() => createRecoveryCode()).toThrow(/not been set up/);
	});

	test('sign every device out, work once, and let the new password be set without the old one', async () => {
		const owner = await createOwner('correct horse');
		await loginWithPassword('correct horse');
		const { deviceCode, expiresAt } = createRecoveryCode();
		expect(authQueries.getAllSessions()).toHaveLength(0);
		expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 55 * 60 * 1000);

		const claimed = claimDeviceCode(deviceCode);
		expect(claimed.purpose).toBe('recovery');
		expect(() => claimDeviceCode(deviceCode)).toThrow(/already been used/);

		await setPassword(owner.user.id, 'battery staple', { sessionTokenHash: claimed.tokenHash });
		await loginWithPassword('battery staple');
	});

	test('a pairing link is not a recovery link: changing the password still needs the old one', async () => {
		const owner = await createOwner('correct horse');
		const { createDeviceCode } = await import('./auth-service');
		const { deviceCode } = createDeviceCode(owner.user.id);
		const claimed = claimDeviceCode(deviceCode);
		expect(claimed.purpose).toBe('pair');
		await expect(setPassword(owner.user.id, 'battery staple', { sessionTokenHash: claimed.tokenHash })).rejects.toThrow(/current password/);
	});
});

describe('setup code', () => {
	test('matches regardless of case, spaces and dashes, and is spent once cleared', () => {
		clearSetupCode();
		const code = getSetupCode();
		expect(code).toMatch(/^[2-9A-HJ-KM-NP-Z]{4}-[2-9A-HJ-KM-NP-Z]{4}$/);
		expect(isSetupCodeValid(code.toLowerCase().replace('-', ' '))).toBe(true);
		expect(isSetupCodeValid('AAAA-AAAA')).toBe(false);
		expect(isSetupCodeValid(undefined)).toBe(false);
		clearSetupCode();
		expect(isSetupCodeValid(code)).toBe(false);
	});
});

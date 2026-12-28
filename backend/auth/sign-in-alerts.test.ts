/** The sign-in history over rows older versions wrote. Only this test's rows are read back and removed. */

import { afterAll, beforeAll, expect, test } from 'bun:test';

import { getDatabase, initializeDatabase } from '../database';
import { auditLogQueries } from '../database/queries';
import { signInHistory } from './sign-in-alerts';

const userId = `user-history-${crypto.randomUUID()}`;
const ipAddress = `test-${crypto.randomUUID()}`;

beforeAll(async () => {
	await initializeDatabase();
	for (const eventDetails of ['Signed in via pat token', ...Array<string>(40).fill('Signed in via session token')]) {
		auditLogQueries.logEvent({ userId, eventType: 'auth:login', eventDetails, ipAddress });
	}
	auditLogQueries.logEvent({ userId, eventType: 'auth:two-factor-failed', eventDetails: 'Right password, wrong codes', ipAddress });
});

afterAll(() => {
	getDatabase().prepare('DELETE FROM auth_audit_log WHERE user_id = ?').run(userId);
});

test('reconnects logged by older versions neither show nor crowd out real sign-ins', () => {
	const mine = signInHistory(30).filter((entry) => entry.ipAddress === ipAddress);
	expect(mine.map((entry) => [entry.what, entry.failed])).toEqual([
		['Right password, wrong codes', true],
		['Signed in with an access token', false]
	]);
	expect(Number.isNaN(new Date(mine[0].at).getTime())).toBe(false);
});

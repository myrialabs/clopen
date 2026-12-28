import { afterAll, beforeAll, expect, test } from 'bun:test';
import { closeDatabase, getDatabase, initializeDatabase } from '../index';
import { createDeviceCode, issueSession, revokeSession } from '../../auth/auth-service';
import { authQueries } from '../queries';
import { pushSubscriptionQueries } from '../queries/push-subscription-queries';

const USER = `user-session-access-${crypto.randomUUID()}`;

beforeAll(async () => {
	await initializeDatabase();
	authQueries.createUser({ id: USER, name: 'x', color: '#000', avatar: 'x', personal_access_token_hash: '', created_at: new Date().toISOString() });
});
afterAll(() => {
	const db = getDatabase();
	for (const table of ['auth_sessions', 'push_subscriptions', 'device_codes']) db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(USER);
	db.prepare('DELETE FROM users WHERE id = ?').run(USER);
	closeDatabase();
});

function device() {
	const { tokenHash } = issueSession(USER, 'password');
	const session = authQueries.getSessionByTokenHash(tokenHash)!;
	const endpoint = `https://push.example/${session.id}`;
	pushSubscriptionQueries.upsert({ userId: USER, endpoint, p256dh: 'k', auth: 'a', sessionId: session.id });
	createDeviceCode(USER, session.id, { sessionTokenHash: tokenHash });
	const has = () => ({
		push: pushSubscriptionQueries.listByUser(USER).some((row) => row.endpoint === endpoint),
		code: !!getDatabase().prepare('SELECT 1 FROM device_codes WHERE label = ?').get(session.id)
	});
	return { session, tokenHash, has };
}

test('revoking a device ends its notifications and pairing links, not those of others', () => {
	const kept = device();
	const lost = device();
	revokeSession(lost.session.id);
	expect(lost.has()).toEqual({ push: false, code: false });
	expect(kept.has()).toEqual({ push: true, code: true });
});

test('a session that expires takes them along', () => {
	const old = device();
	getDatabase().prepare("UPDATE auth_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(old.session.id);
	authQueries.deleteExpiredSessions();
	expect(old.has()).toEqual({ push: false, code: false });
});

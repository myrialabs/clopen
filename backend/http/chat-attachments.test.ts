/**
 * The chat attachment routes: a file goes up as a stream and comes back as
 * the stored original, a folder is stored from files already up, and nothing
 * is served to a caller without a session.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';

import { chatAttachmentsRoute } from './chat-attachments';
import { authQueries } from '../database/queries';
import { hashToken } from '../auth/tokens';
import { closeDatabase, getDatabase, initializeDatabase } from '../database';
import { blobPath } from '$backend/chat/attachment-store';

let userId: string;
let token: string;
const created: string[] = [];

function request(path: string, init: RequestInit = {}, auth = true): Request {
	return new Request(`http://localhost${path}`, {
		...init,
		headers: { ...(auth && { authorization: `Bearer ${token}` }), ...(init.headers as Record<string, string> | undefined) }
	});
}

async function upload(text: string): Promise<{ blob: string; size: number }> {
	const bytes = new TextEncoder().encode(text);
	const response = await chatAttachmentsRoute.handle(request(`/api/chat/attachments?size=${bytes.length}`, { method: 'POST', body: bytes }));
	expect(response.status).toBe(200);
	const stored = (await response.json()) as { blob: string; size: number };
	created.push(stored.blob);
	return stored;
}

beforeAll(async () => {
	await initializeDatabase();
	userId = randomUUID();
	token = randomUUID();
	const now = new Date().toISOString();
	authQueries.createUser({ id: userId, name: 'Attachment Test', color: '#000000', avatar: 'test', personal_access_token_hash: null, created_at: now });
	authQueries.createSession({
		id: randomUUID(),
		user_id: userId,
		token_hash: hashToken(token),
		expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
		created_at: now,
		last_active_at: now,
		user_agent: null,
		ip_address: null,
		source: null
	});
});

afterAll(() => {
	getDatabase().prepare('DELETE FROM users WHERE id = ?').run(userId);
	for (const blob of created) rmSync(blobPath(blob), { force: true });
	closeDatabase();
});

describe('chat attachment routes', () => {
	it('stores an upload and serves the same bytes back', async () => {
		const text = `hello ${randomUUID()}`;
		const { blob, size } = await upload(text);
		expect(size).toBe(text.length);
		const response = await chatAttachmentsRoute.handle(request(`/api/chat/attachments/${blob}?type=text/plain&name=hello.txt`));
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/plain');
		expect(await response.text()).toBe(text);
	});

	it('refuses an upload whose body does not match its declared size', async () => {
		const response = await chatAttachmentsRoute.handle(request('/api/chat/attachments?size=999', { method: 'POST', body: 'short' }));
		expect(response.status).toBe(400);
	});

	it('stores a folder from files already uploaded', async () => {
		const readme = await upload(`readme ${randomUUID()}`);
		const response = await chatAttachmentsRoute.handle(request('/api/chat/attachments/folder', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'docs', entries: [{ path: 'README.md', blob: readme.blob, size: readme.size, mediaType: 'text/markdown' }] })
		}));
		expect(response.status).toBe(200);
		const folder = (await response.json()) as { blob: string; count: number; size: number };
		created.push(folder.blob);
		expect(folder.count).toBe(1);
		expect(folder.size).toBe(readme.size);
	});

	it('serves nothing without a session, and nothing it does not store', async () => {
		const { blob } = await upload(`private ${randomUUID()}`);
		expect((await chatAttachmentsRoute.handle(request(`/api/chat/attachments/${blob}`, {}, false))).status).toBe(401);
		expect((await chatAttachmentsRoute.handle(request(`/api/chat/attachments/${'f'.repeat(64)}`))).status).toBe(404);
		expect((await chatAttachmentsRoute.handle(request('/api/chat/attachments/../../etc/passwd'))).status).not.toBe(200);
	});
});

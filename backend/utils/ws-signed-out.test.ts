/** What a socket still receives when it is not, or no longer, signed in. */
import { describe, expect, test } from 'bun:test';
import type { WSConnection } from '$shared/utils/ws-server';
import { ws } from './ws';

function socket() {
	const received: string[] = [];
	const conn = { raw: {}, readyState: 1, send: (data: string) => received.push(JSON.parse(data).action), close: () => {} } as unknown as WSConnection;
	ws.register(conn);
	return { conn, received };
}

const announce = () => ws.emit.global('ports:badge', { count: 1 });
const toProject = (id: string) => ws.emit.project(id, 'deployments:changed', { projectId: id });

describe('signed-out sockets', () => {
	test('broadcasts reach signed-in devices only', () => {
		const stranger = socket();
		const owner = socket();
		ws.setAuth(owner.conn, 'user-a', 'hash-a');
		announce();
		expect(owner.received).toContain('ports:badge');
		expect(stranger.received).toEqual([]);
		ws.unregister(owner.conn);
		ws.unregister(stranger.conn);
	});

	for (const [how, signOut] of [
		['signing out', (conn: WSConnection) => ws.clearAuth(conn)],
		['signing out everywhere', () => void ws.clearAllAuth()],
		['being revoked', () => void ws.invalidateSessionByHash('hash-b', 'gone')]
	] as const) {
		test(`${how} ends every subscription`, () => {
			const { conn, received } = socket();
			let cleaned = 0;
			ws.setAuth(conn, 'user-b', 'hash-b');
			ws.setProject(conn, 'project-b');
			ws.joinChatSession(conn, 'chat-b');
			ws.addCleanup(conn, () => cleaned++);
			toProject('project-b');
			expect(received).toContain('deployments:changed');

			signOut(conn);
			received.length = 0;
			announce();
			toProject('project-b');
			expect(received).toEqual([]);
			expect(ws.getConnectionState(conn)).toMatchObject({ userId: null, projectId: null, authenticated: false });
			ws.unregister(conn);
			expect(cleaned).toBe(1);
		});
	}
});

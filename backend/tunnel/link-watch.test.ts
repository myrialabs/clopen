import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';

const CLOPEN_SERVICE = 'http://localhost:9141';
const tunnels = [
	{ id: `quick:${CLOPEN_SERVICE}`, type: 'quick', service: CLOPEN_SERVICE },
	{ id: 'quick:http://localhost:3000', type: 'quick', service: 'http://localhost:3000' }
];
const kit = Object.assign(new EventEmitter(), { list: () => tunnels });

mock.module('$backend/tunnel/tunnel-config', () => ({
	tunnelKit: kit,
	isClopenTunnel: (t: { service?: string }) => t.service === CLOPEN_SERVICE
}));

const pushes: { userId: string; title: string; url?: string }[] = [];
mock.module('$backend/push/sender', () => ({
	sendPushToUser: async (userId: string, payload: { title: string; url?: string }) => {
		pushes.push({ userId, title: payload.title, url: payload.url });
		return 1;
	}
}));

const chats: string[] = [];
mock.module('$backend/chat-apps', () => ({
	notifyLinkedChats: async (text: string) => {
		chats.push(text);
		return 1;
	}
}));

let setUp = true;
mock.module('$backend/auth/auth-service', () => ({
	getOwner: () => (setUp ? { id: 'owner-1' } : null),
	needsSetup: () => !setUp
}));
mock.module('$backend/auth/setup-code', () => ({ getSetupCode: () => 'ABCD-EFGH' }));

let info: { publicUrl: string | null; tunnelRequested?: boolean } | null = null;
mock.module('$shared/utils/runtime-info', () => ({
	readRuntimeInfo: () => info,
	updateRuntimeInfo: (_dir: string, patch: { publicUrl: string }) => {
		if (info) info = { ...info, ...patch };
	}
}));

const { watchClopenTunnel } = await import('./link-watch');
watchClopenTunnel();

/** Let the async notifier finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

beforeEach(() => {
	pushes.length = 0;
	chats.length = 0;
	setUp = true;
	info = { publicUrl: 'https://old.trycloudflare.com' };
});

describe("Clopen's own link", () => {
	test('a replaced link reaches the owner, the chat apps and clopen status', async () => {
		kit.emit('recovered', { id: `quick:${CLOPEN_SERVICE}`, previousUrl: 'https://old.trycloudflare.com', publicUrl: 'https://new.trycloudflare.com' });
		await settle();

		expect(pushes).toEqual([{ userId: 'owner-1', title: 'Clopen has a new link', url: 'https://new.trycloudflare.com' }]);
		expect(chats).toHaveLength(1);
		expect(chats[0]).toContain('https://new.trycloudflare.com');
		expect(info?.publicUrl).toBe('https://new.trycloudflare.com');
	});

	test("another service's tunnel getting a new link is not announced", async () => {
		kit.emit('recovered', { id: 'quick:http://localhost:3000', previousUrl: 'https://a.trycloudflare.com', publicUrl: 'https://b.trycloudflare.com' });
		await settle();

		expect(pushes).toHaveLength(0);
		expect(chats).toHaveLength(0);
		expect(info?.publicUrl).toBe('https://old.trycloudflare.com');
	});

	test('before setup there is nobody to tell — the setup link goes to the log', async () => {
		setUp = false;
		const lines: string[] = [];
		const log = console.log;
		console.log = (line: string) => lines.push(line);
		try {
			kit.emit('recovered', { id: `quick:${CLOPEN_SERVICE}`, previousUrl: 'https://old.trycloudflare.com', publicUrl: 'https://new.trycloudflare.com' });
			await settle();
		} finally {
			console.log = log;
		}

		expect(pushes).toHaveLength(0);
		expect(chats).toHaveLength(0);
		expect(lines.join('\n')).toContain('https://new.trycloudflare.com/#setup/ABCD-EFGH');
	});

	test('a link shown elsewhere is not overwritten in clopen status', async () => {
		info = { publicUrl: 'https://clopen.example.com' };
		kit.emit('recovered', { id: `quick:${CLOPEN_SERVICE}`, previousUrl: 'https://old.trycloudflare.com', publicUrl: 'https://new.trycloudflare.com' });
		await settle();

		expect(info.publicUrl).toBe('https://clopen.example.com');
	});
});

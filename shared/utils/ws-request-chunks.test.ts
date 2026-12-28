/** A large request leaves the client in pieces; the server takes them from signed-in connections only. */
import { afterEach, expect, test } from 'bun:test';
import { Elysia, t } from 'elysia';
import { WSClient } from './ws-client';
import { createRouter } from './ws-server';
import { REQUEST_CHUNK_CHARS } from './ws-chunk';

const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

async function connect(signedIn: boolean) {
	const received: string[] = [];
	const router = createRouter().http('test:save', { data: t.Object({ content: t.String() }), response: t.Object({ length: t.Number() }) }, async ({ data }) => {
		received.push(data.content);
		return { length: data.content.length };
	});
	router.setChunkGate(() => signedIn);
	const app = new Elysia({ websocket: { maxPayloadLength: 4 * REQUEST_CHUNK_CHARS } }).use(router.asPlugin('/ws')).listen(0);
	const client = new WSClient<{ client: any; server: any }>(`ws://localhost:${app.server!.port}/ws`, { autoReconnect: false });
	stops.push(() => { client.disconnect(); void app.stop(true); });
	await client.waitUntilConnected(5000);
	const save = (content: string, timeout = 5000) => client.http('test:save' as never, { content } as never, timeout) as Promise<{ length: number }>;
	return { received, save };
}

// Emoji and quotes: neither a split character nor escaping may change the text.
const LARGE = '😀"\\\n'.repeat(REQUEST_CHUNK_CHARS);

test('a request larger than one frame may be arrives intact, two at once too', async () => {
	const { received, save } = await connect(true);
	const other = LARGE.replaceAll('😀', '🎉');
	const replies = await Promise.all([save(LARGE), save(other), save('small')]);
	expect(replies.map((reply) => reply.length)).toEqual([LARGE.length, other.length, 5]);
	expect(received.includes(LARGE) && received.includes(other)).toBe(true);
});

test('pieces from a connection that may not send them are dropped, its small requests still work', async () => {
	const { received, save } = await connect(false);
	await expect(save(LARGE, 300)).rejects.toThrow();
	expect((await save('small')).length).toBe(5);
	expect(received).toEqual(['small']);
});

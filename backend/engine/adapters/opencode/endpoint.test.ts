import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { fetchEndpointModels, resolveEndpoint, withKnownModels } from './endpoint';

const PLAN = 'https://api-plan.vikey.ai/v1';
let server: ReturnType<typeof Bun.serve>;
let base: string;

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		fetch(req) {
			const { pathname } = new URL(req.url);
			if (pathname === '/html/models') return new Response('<html></html>');
			if (pathname !== '/v1/models') return new Response('', { status: 404 });
			if (req.headers.get('authorization') !== 'Bearer good') return new Response('', { status: 401 });
			return Response.json({ data: [{ id: 'a', context_window: 1000 }, { id: 'b', context_length: 2000 }, { id: 'c', name: 'C' }, null, {}] });
		}
	});
	base = `http://localhost:${server.port}`;
});
afterAll(() => { server.stop(true); });

describe('fetchEndpointModels', () => {
	test('signs in and reads the context under either name', async () => {
		expect(await fetchEndpointModels(`${base}/v1/`, 'good')).toEqual([{ id: 'a', context: 1000 }, { id: 'b', context: 2000 }, { id: 'c', name: 'C' }]);
	});

	test('says why there is no list', async () => {
		expect(fetchEndpointModels(`${base}/v1`)).rejects.toThrow('needs an API key');
		expect(fetchEndpointModels(`${base}/v1`, 'bad')).rejects.toThrow('did not accept');
		expect(fetchEndpointModels(base, 'good')).rejects.toThrow('No model list');
		expect(fetchEndpointModels(`${base}/html`)).rejects.toThrow('did not answer with a model list');
	});
});

describe('known models', () => {
	test('the Vikey Token Plan always offers its main model', () => {
		expect(withKnownModels(`${PLAN}/`, [{ id: 'bonus' }]).map(m => [m.id, m.context])).toEqual([['vikey/plan', 200000], ['bonus', undefined]]);
	});

	test('what the server reports about it wins, without a duplicate', () => {
		expect(withKnownModels(PLAN, [{ id: 'vikey/plan', context: 300000 }])).toEqual([{ id: 'vikey/plan', name: 'Vikey Plan', context: 300000 }]);
	});

	test('other endpoints gain nothing', () => {
		expect(withKnownModels('https://api.vikey.ai/v1', [])).toEqual([]);
	});
});

describe('resolveEndpoint', () => {
	test('fills the address and picks the key from a bundle', () => {
		expect(resolveEndpoint('https://x/${ACCOUNT_ID}/v1', '{"ACCOUNT_ID":"42","X_API_KEY":"k"}')).toEqual({ baseURL: 'https://x/42/v1', apiKey: 'k' });
	});

	test('takes a plain key as it is, and none when there is none', () => {
		expect(resolveEndpoint('https://x', 'k')).toEqual({ baseURL: 'https://x', apiKey: 'k' });
		expect(resolveEndpoint('https://x', '')).toEqual({ baseURL: 'https://x' });
	});
});

/** Pages and files served to anyone with the address, on the origin that keeps the session. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { MONACO_PATH, MONACO_VERSION } from '$shared/constants/monaco';
import { sharedFilePolicy } from './files-shared';
import { readUpTo } from './integration-hooks';
import { monacoAssetsRoute, monacoFile } from './monaco-assets';
import { oauthResultPage } from './oauth-page';
import { sandboxFrameRoute } from './sandbox-frame';

test('text from the address never becomes markup on the sign-in page', async () => {
	const page = oauthResultPage('Sign-in <b>', 'returned: <img src=x onerror=x()>');
	expect(page.headers.get('content-security-policy')).not.toMatch(/script-src [^;]*'unsafe-inline'/);
	const html = await page.text();
	expect(html).not.toContain('<img');
	expect(html).not.toContain('<b>');
});

describe('shared files', () => {
	test('what can run scripts is sandboxed', () => {
		for (const type of ['text/html;charset=utf-8', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/octet-stream']) {
			expect(sharedFilePolicy(type)['Content-Security-Policy']).toStartWith('sandbox');
			expect(sharedFilePolicy(type)['Content-Security-Policy']).not.toContain('allow-same-origin');
		}
	});
	test('pictures, video and PDF show as before', () => {
		for (const type of ['image/png', 'video/mp4', 'application/pdf', 'text/plain;charset=utf-8']) expect(sharedFilePolicy(type)).toEqual({});
	});
});

test('the sandbox page never shares Clopen\'s origin', async () => {
	const response = await sandboxFrameRoute.handle(new Request('http://localhost/api/sandbox-frame'));
	const policy = response.headers.get('content-security-policy') ?? '';
	expect(policy).toStartWith('sandbox ');
	expect(policy).not.toContain('allow-same-origin');
	// It would carry over to the document written into it (white text on white).
	expect(await response.text()).not.toContain('color-scheme');
});

test('a body is read up to the limit and no further', async () => {
	let sent = 0;
	const endless = new ReadableStream<Uint8Array>({ pull(controller) { sent++; controller.enqueue(new Uint8Array(1024)); } });
	expect(await readUpTo(endless, 10 * 1024)).toBeNull();
	expect(sent).toBeLessThan(20);
	expect((await readUpTo(new Response('hello').body, 5))?.byteLength).toBe(5);
});

describe('the code editor\'s files', () => {
	test('are the installed version', () => {
		const manifest = JSON.parse(readFileSync('node_modules/monaco-editor/package.json', 'utf8')) as { version: string };
		expect(manifest.version).toBe(MONACO_VERSION);
	});
	test('are served, and nothing outside their folder', async () => {
		expect((await monacoAssetsRoute.handle(new Request(`http://localhost${MONACO_PATH}/loader.js`))).status).toBe(200);
		expect(monacoFile('loader.js')).not.toBeNull();
		for (const path of ['../../package.json', '..%2f..%2fpackage.json', '/etc/passwd', '%']) expect(monacoFile(path)).toBeNull();
	});
});

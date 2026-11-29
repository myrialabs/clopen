import { describe, expect, test } from 'bun:test';

import { clientIpFromRequest, clientIpFromConnection, isDirectLoopbackRequest } from './client-ip';

const server = (address: string | null) => ({
	requestIP: () => (address === null ? null : { address })
});

describe('clientIpFromRequest', () => {
	test('believes forwarding headers from a proxy on a private address', () => {
		const request = new Request('http://localhost/upload', { headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.2' } });
		expect(clientIpFromRequest(request, server('10.0.0.1'))).toBe('203.0.113.7');
	});

	test('ignores forwarding headers a public client made up', () => {
		const request = new Request('http://localhost/upload', { headers: { 'x-forwarded-for': '1.1.1.1' } });
		expect(clientIpFromRequest(request, server('203.0.113.50'))).toBe('203.0.113.50');
	});

	test('falls back to the socket address on a direct connection', () => {
		expect(clientIpFromRequest(new Request('http://localhost/upload'), server('::1'))).toBe('::1');
	});

	test('returns undefined when neither header nor socket resolves', () => {
		const request = new Request('http://localhost/upload');
		expect(clientIpFromRequest(request, server(null))).toBeUndefined();
		expect(clientIpFromRequest(request, null)).toBeUndefined();
	});
});

describe('isDirectLoopbackRequest', () => {
	test('is true only for loopback with no proxy in between', () => {
		expect(isDirectLoopbackRequest(new Request('http://localhost/x'), server('127.0.0.1'))).toBe(true);
		const proxied = new Request('http://localhost/x', { headers: { 'x-forwarded-for': '203.0.113.7' } });
		expect(isDirectLoopbackRequest(proxied, server('127.0.0.1'))).toBe(false);
		expect(isDirectLoopbackRequest(new Request('http://localhost/x'), server('192.168.1.4'))).toBe(false);
	});
});

describe('clientIpFromConnection', () => {
	test('reads the socket remote address', () => {
		const conn = { raw: { remoteAddress: '192.168.1.100' } } as any;
		expect(clientIpFromConnection(conn)).toBe('192.168.1.100');
	});

	test('uses what a proxy reported on the upgrade request', () => {
		const conn = { raw: { remoteAddress: '127.0.0.1' }, data: { headers: { host: 'clopen.example.com', 'x-forwarded-for': '198.51.100.9' } } } as any;
		expect(clientIpFromConnection(conn)).toBe('198.51.100.9');
	});

	test('returns undefined when the address is unavailable', () => {
		expect(clientIpFromConnection({ raw: {} } as any)).toBeUndefined();
		expect(clientIpFromConnection({} as any)).toBeUndefined();
	});
});

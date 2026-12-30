import { describe, it, expect } from 'bun:test';
import { hostnameOf, isDirectLoopback, isLoopbackIp, isPrivateIp, resolveAccess } from './access';

const headers = (entries: Record<string, string>) => new Headers(entries);

describe('resolveAccess — local', () => {
	it('accepts the own tab on this machine', () => {
		expect(resolveAccess(headers({ host: 'localhost:9141', origin: 'http://localhost:9141' }), '127.0.0.1').local).toBe(true);
		expect(resolveAccess(headers({ host: '127.0.0.1:9141', origin: 'http://127.0.0.1:9141' }), '::ffff:127.0.0.1').local).toBe(true);
		expect(resolveAccess(headers({ host: '[::1]:9141', origin: 'http://[::1]:9141' }), '::1').local).toBe(true);
	});

	it('accepts a local client that sends no Origin (not a browser)', () => {
		expect(resolveAccess(headers({ host: 'localhost:9141' }), '127.0.0.1').local).toBe(true);
	});

	it('rejects a page on another site opening a socket to localhost', () => {
		expect(resolveAccess(headers({ host: 'localhost:9141', origin: 'https://evil.example' }), '127.0.0.1').local).toBe(false);
		// Same host, different port: another local app's page.
		expect(resolveAccess(headers({ host: 'localhost:9141', origin: 'http://localhost:3000' }), '127.0.0.1').local).toBe(false);
	});

	it('rejects a reverse proxy or tunnel on the same machine', () => {
		expect(resolveAccess(headers({ host: 'localhost:9141', 'x-forwarded-for': '203.0.113.9' }), '127.0.0.1').local).toBe(false);
		expect(resolveAccess(headers({ host: 'clopen.example.com', origin: 'https://clopen.example.com' }), '127.0.0.1').local).toBe(false);
		expect(resolveAccess(headers({ host: 'abc.trycloudflare.com', 'cf-connecting-ip': '198.51.100.4' }), '127.0.0.1').local).toBe(false);
	});

	it('rejects DNS rebinding — a public name resolving to loopback', () => {
		expect(resolveAccess(headers({ host: 'rebind.attacker.example:9141', origin: 'http://rebind.attacker.example:9141' }), '127.0.0.1').local).toBe(false);
	});

	it('rejects anything not on loopback', () => {
		expect(resolveAccess(headers({ host: 'localhost:9141' }), '192.168.1.20').local).toBe(false);
		expect(resolveAccess(headers({ host: 'localhost:9141' }), undefined).local).toBe(false);
	});
});

describe('resolveAccess — clientIp', () => {
	it('believes forwarding headers from a proxy on a private address', () => {
		expect(resolveAccess(headers({ host: 'x', 'x-forwarded-for': '203.0.113.9, 10.0.0.2' }), '127.0.0.1').clientIp).toBe('203.0.113.9');
		expect(resolveAccess(headers({ host: 'x', 'cf-connecting-ip': '198.51.100.4' }), '172.18.0.3').clientIp).toBe('198.51.100.4');
		expect(resolveAccess(headers({ host: 'x', forwarded: 'for="[2001:db8::7]";proto=https' }), '10.1.2.3').clientIp).toBe('2001:db8::7');
	});

	it('does not believe an address the visitor put in the header itself', () => {
		// nginx's $proxy_add_x_forwarded_for appends to what the visitor sent.
		expect(resolveAccess(headers({ host: 'x', 'x-forwarded-for': '1.1.1.1, 203.0.113.9' }), '127.0.0.1').clientIp).toBe('203.0.113.9');
		expect(resolveAccess(headers({ host: 'x', forwarded: 'for=1.1.1.1, for=203.0.113.9' }), '127.0.0.1').clientIp).toBe('203.0.113.9');
	});

	it('counts back over the proxies CLOPEN_PROXY_HOPS names', () => {
		const chain = headers({ host: 'x', 'x-forwarded-for': '1.1.1.1, 203.0.113.9, 172.70.1.1' });
		expect(resolveAccess(chain, '127.0.0.1').clientIp).toBe('172.70.1.1');
		expect(resolveAccess(chain, '127.0.0.1', 2).clientIp).toBe('203.0.113.9');
		expect(resolveAccess(chain, '127.0.0.1', 9).clientIp).toBe('1.1.1.1');
	});

	it('reads a LAN visitor and an address with a port', () => {
		expect(resolveAccess(headers({ host: 'x', 'x-forwarded-for': '192.168.1.9' }), '127.0.0.1').clientIp).toBe('192.168.1.9');
		expect(resolveAccess(headers({ host: 'x', 'x-forwarded-for': '203.0.113.9:51234' }), '127.0.0.1').clientIp).toBe('203.0.113.9');
	});

	it('ignores forwarding headers from a public peer, which could have made them up', () => {
		expect(resolveAccess(headers({ host: 'x', 'x-forwarded-for': '1.1.1.1' }), '203.0.113.50').clientIp).toBe('203.0.113.50');
	});

	it('believes only the peers CLOPEN_TRUSTED_PROXIES names, when it is set', () => {
		const claim = headers({ host: 'x', 'x-forwarded-for': '203.0.113.9' });
		process.env.CLOPEN_TRUSTED_PROXIES = '172.18.0.3, 10.1.0.0/16';
		try {
			expect(resolveAccess(claim, '172.18.0.3').clientIp).toBe('203.0.113.9');
			expect(resolveAccess(claim, '10.1.9.9').clientIp).toBe('203.0.113.9');
			expect(resolveAccess(claim, '172.18.0.1').clientIp).toBe('172.18.0.1');
			// A visitor the proxy sees on a private address (Docker's gateway, a LAN)
			// cannot pass for someone else by sending the header themselves.
			const viaGateway = headers({ host: 'x', 'x-forwarded-for': '9.9.9.9, 172.17.0.1' });
			expect(resolveAccess(viaGateway, '172.18.0.3').clientIp).toBe('172.17.0.1');
			// Two named proxies in a row are both skipped.
			const twoProxies = headers({ host: 'x', 'x-forwarded-for': '9.9.9.9, 203.0.113.9, 10.1.0.7' });
			expect(resolveAccess(twoProxies, '172.18.0.3').clientIp).toBe('203.0.113.9');
		} finally {
			delete process.env.CLOPEN_TRUSTED_PROXIES;
		}
	});

	it('falls back to the socket address', () => {
		expect(resolveAccess(headers({ host: 'x' }), '::ffff:192.168.1.20').clientIp).toBe('192.168.1.20');
	});
});

describe('address helpers', () => {
	it('classifies addresses', () => {
		expect(isLoopbackIp('127.0.0.53')).toBe(true);
		expect(isLoopbackIp('128.0.0.1')).toBe(false);
		for (const ip of ['10.0.0.1', '172.16.5.4', '192.168.0.1', '100.100.1.1', 'fd12:3456::1', 'fe80::1']) expect(isPrivateIp(ip)).toBe(true);
		for (const ip of ['172.32.0.1', '100.128.0.1', '8.8.8.8', '2001:db8::1']) expect(isPrivateIp(ip)).toBe(false);
	});

	it('reads hostnames out of Host headers', () => {
		expect(hostnameOf('localhost:9141')).toBe('localhost');
		expect(hostnameOf('[::1]:9141')).toBe('::1');
		expect(hostnameOf('Example.COM')).toBe('example.com');
		expect(hostnameOf('::1')).toBe('::1');
	});

	it('treats only proxy-free loopback as direct for HTTP routes', () => {
		expect(isDirectLoopback(headers({ host: 'localhost:9161' }), '127.0.0.1')).toBe(true);
		expect(isDirectLoopback(headers({ host: 'localhost:9161', 'x-forwarded-for': '1.2.3.4' }), '127.0.0.1')).toBe(false);
		expect(isDirectLoopback(headers({ host: 'localhost:9161' }), '10.0.0.5')).toBe(false);
	});
});

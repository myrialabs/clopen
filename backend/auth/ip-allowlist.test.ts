/** Allowed addresses. The stored list is stubbed: it is one per install, and the test database is shared. */

import { beforeEach, describe, expect, mock, test } from 'bun:test';

let stored = { ip_allowlist_enabled: 0, ip_allowlist: '[]' };

mock.module('$backend/database/queries', () => ({
	authSecurityQueries: {
		getIpAllowlist: () => stored,
		setIpAllowlist: (_userId: string, enabled: boolean, json: string) => {
			stored = { ip_allowlist_enabled: enabled ? 1 : 0, ip_allowlist: json };
		}
	}
}));

const { blockedAddress, isInRange, isOpenPath, parseRange, saveIpAllowlist, suggestedRange } = await import('./ip-allowlist');

const remote = (clientIp: string | undefined) => ({ local: false, clientIp });
const list = (...ranges: string[]) => ({ enabled: true, entries: ranges.map((range) => ({ range, label: '' })) });

beforeEach(() => {
	stored = { ip_allowlist_enabled: 0, ip_allowlist: '[]' };
});

describe('ranges', () => {
	test('match at their edges', () => {
		expect(isInRange('203.0.113.0/24', '203.0.113.255')).toBe(true);
		expect(isInRange('203.0.113.0/24', '203.0.114.0')).toBe(false);
		expect(isInRange('203.0.113.7', '203.0.113.7')).toBe(true);
		expect(isInRange('203.0.113.7', '203.0.113.8')).toBe(false);
		expect(isInRange('203.0.113.7', '::ffff:203.0.113.7')).toBe(true);
		expect(isInRange('2001:db8:1:2::/64', '2001:db8:1:2:ffff::1')).toBe(true);
		expect(isInRange('2001:db8:1:2::/64', '2001:db8:1:3::1')).toBe(false);
	});

	test('refuse what is not an address', () => {
		for (const text of ['', 'example.com', '1.2.3', '1.2.3.256', '01.2.3.4', '1.2.3.4/33', '1.2.3.4/', '1.2.3.4/8/8', '1:2:3', '::1::', '2001:db8::/129', '1:2:3:4:5:6:7:8::']) {
			expect(parseRange(text)).toBeNull();
		}
	});

	test('suggest the network for IPv6, the address for IPv4', () => {
		expect(suggestedRange('203.0.113.7')).toBe('203.0.113.7');
		const range = suggestedRange('2001:db8:1:2:a:b:c:d');
		expect(range).toBe('2001:db8:1:2::/64');
		expect(isInRange(suggestedRange('2001:db8::1'), '2001:db8::ffff')).toBe(true);
	});
});

describe('who gets in', () => {
	test('everyone while it is off', () => {
		expect(blockedAddress(remote('198.51.100.1'))).toBeNull();
	});

	test('listed addresses and this computer, nobody else', () => {
		saveIpAllowlist('u', list('203.0.113.0/24'), remote('203.0.113.7'));
		expect(blockedAddress(remote('203.0.113.99'))).toBeNull();
		expect(blockedAddress(remote('198.51.100.1'))).toBe('198.51.100.1');
		expect(blockedAddress(remote(undefined))).toBe('unknown');
		expect(blockedAddress({ local: true, clientIp: '127.0.0.1' })).toBeNull();
		// A proxy that names nobody arrives from loopback without being local.
		expect(blockedAddress(remote('127.0.0.1'))).toBe('127.0.0.1');
	});

	test('a change made by another process (clopen recover) counts at once', () => {
		saveIpAllowlist('u', list('203.0.113.7'), remote('203.0.113.7'));
		expect(blockedAddress(remote('198.51.100.1'))).not.toBeNull();
		stored = { ...stored, ip_allowlist_enabled: 0 };
		expect(blockedAddress(remote('198.51.100.1'))).toBeNull();
	});
});

describe('saving', () => {
	test('refuses to lock out whoever saves it, except on this computer', () => {
		expect(() => saveIpAllowlist('u', list('203.0.113.7'), remote('198.51.100.1'))).toThrow(/locked out/);
		expect(() => saveIpAllowlist('u', list(), { local: true, clientIp: '127.0.0.1' })).toThrow(/Add an address/);
		expect(stored.ip_allowlist_enabled).toBe(0);
		saveIpAllowlist('u', list('203.0.113.7'), { local: true, clientIp: '127.0.0.1' });
		expect(stored.ip_allowlist_enabled).toBe(1);
	});

	test('refuses ranges that let everyone in', () => {
		for (const range of ['0.0.0.0/0', '::/0', '127.0.0.1', '127.0.0.0/8', '::1']) {
			expect(() => saveIpAllowlist('u', list('203.0.113.7', range), remote('203.0.113.7'))).toThrow();
		}
	});
});

test('only paths meant for others stay open', () => {
	for (const path of ['/', '/assets/app.js', '/api/health', '/api/files/shared', '/api/integrations/hooks/github']) expect(isOpenPath(path)).toBe(true);
	for (const path of ['/api', '/mcp', '/mcp/ext/x', '/api/files/download', '/api/files/shared/x', '/api/update/status', '/api/anything-new']) expect(isOpenPath(path)).toBe(false);
});

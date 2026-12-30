import { describe, expect, test } from 'bun:test';
import { authRateLimiter } from './rate-limiter';

const ROUTE = 'auth:login-password';

async function burst(count: number, address: (index: number) => string): Promise<number> {
	let checked = 0;
	await Promise.allSettled(Array.from({ length: count }, (_, index) => authRateLimiter.run([address(index)], ROUTE, async () => {
		checked++;
		await Bun.sleep(5);
		throw new Error('Wrong password');
	})));
	return checked;
}

describe('a burst of sign-in attempts', () => {
	test('sent at once gets no further than one after another', async () => {
		expect(await burst(50, () => '198.51.100.1')).toBe(5);
		expect(authRateLimiter.check('198.51.100.1', ROUTE)).toContain('Too many failed attempts');
	});

	test('from many addresses of one IPv6 network counts as one visitor', async () => {
		expect(await burst(50, (index) => `2001:db8:1:2::${(index + 1).toString(16)}`)).toBe(5);
		expect(authRateLimiter.check('2001:db8:1:2:ffff::1', ROUTE)).not.toBeNull();
		expect(authRateLimiter.check('2001:db8:1:3::1', ROUTE)).toBeNull();
	});

	test('leaves room again once attempts are done', async () => {
		for (let i = 0; i < 10; i++) expect(await authRateLimiter.run(['198.51.100.2'], ROUTE, () => 'in')).toBe('in');
	});
});

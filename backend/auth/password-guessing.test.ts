import { expect, test } from 'bun:test';
import { hashPassword, verifyPassword } from './password';

test('endless guessing gets slow for everyone guessing, not for the right password', async () => {
	const hash = await hashPassword('the right one');
	const time = async (password: string) => {
		const start = performance.now();
		await verifyPassword(password, hash);
		return performance.now() - start;
	};
	expect(await time('wrong')).toBeLessThan(1500);
	for (let i = 0; i < 10; i++) await Promise.all([time('wrong'), time('wrong'), time('wrong')]);
	expect(await time('wrong')).toBeGreaterThan(1900);
	expect(await time('the right one')).toBeLessThan(1500);
}, 20_000);

test('a flood of guesses does not keep out an address the owner has used', async () => {
	const hash = await hashPassword('the right one');
	let flooding = true;
	const guess = async () => { while (flooding) { await verifyPassword('wrong', hash).catch(() => {}); await Bun.sleep(5); } };
	const flood = Array.from({ length: 40 }, guess);
	await Bun.sleep(300);
	await expect(verifyPassword('the right one', hash)).rejects.toThrow('Too many sign-ins');
	const start = performance.now();
	expect(await verifyPassword('the right one', hash, true)).toBe(true);
	expect(performance.now() - start).toBeLessThan(1500);
	flooding = false;
	await Promise.all(flood);
}, 90_000);

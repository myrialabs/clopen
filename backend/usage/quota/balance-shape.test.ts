/**
 * What a balance response reads as when the provider has no reader of its own.
 * Shapes marked "documented" follow the provider's published docs; the amounts
 * are made up.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readGuessedBalance } from './balance-readers';
import { guessBalance, guessLimits } from './balance-shape';
import { DAY } from './sources';

const usd = (amount: number) => ({ amount, currency: 'USD' });

/** Kunavo, documented: GET /v1/balance. */
const kunavo = {
	object: 'balance', balance_usd: 12.5, reserved_usd: 3.06, available_usd: 9.44,
	api_key: {
		id: 'k', name: 'production', prefix: 'sk',
		monthly_limit: { limit_usd: 50, spent_usd: 12.25, remaining_usd: 37.75, resets_at: '2026-11-01T00:00:00.000Z' },
		group_monthly_limit: null,
	},
	account: { monthly_cap: { limit_usd: 200, spent_usd: 200, remaining_usd: 0, resets_at: '2026-11-01T00:00:00.000Z' } },
	auto_recharge: { status: 'off' },
};

describe('guessBalance', () => {
	test('reads the documented ai& shape: a decimal string and a lower-case currency', () => {
		expect(guessBalance({ balance: ' 42.75000000 ', currency: 'usd' })).toEqual(usd(42.75));
	});

	test('reads an amount wrapped in an object (TeamoRouter and Impossibl, documented)', () => {
		expect(guessBalance({ balance: { value: '85.320000', currency: 'USD' } })).toEqual(usd(85.32));
		// Impossibl: 1,000,000 credits = $1, so the credits are not dollars.
		expect(guessBalance({ balance: { credits: 10_000_000, usd: 10 }, min_topup_usd: 5 })).toEqual(usd(10));
	});

	test('what is spendable wins over the gross balance, whatever the unit', () => {
		expect(guessBalance({ data: { balance: 10, available_balance: 7 } })).toEqual(usd(7));
		expect(guessBalance({ balance: 10, available_cents: 700 })).toEqual(usd(7));
		expect(guessBalance({ balance_usd: 10, available_micro_usd: 7_000_000 })).toEqual(usd(7));
		expect(guessBalance({ balance: 10, availableUsd: 7 })).toEqual(usd(7));
		expect(guessBalance({ balance_cents: 1000, total_available: 7 })).toEqual(usd(7));
		expect(guessBalance({ balance: { total: 10, available: 7 } })).toEqual(usd(7));
	});

	test('Kunavo reports both the wallet and what remains after holds', () => {
		expect(guessBalance(kunavo)).toEqual(usd(9.44));
		expect(guessBalance({ balance_usd: 10, reserved_usd: 10, available_usd: 0 })).toEqual(usd(0));
		expect(guessBalance({ balance_usd: 10 })).toEqual(usd(10));
	});

	test('converts cents and micro units', () => {
		expect(guessBalance({ available_cents: 1250 })).toEqual(usd(12.5));
		expect(guessBalance({ balance_micro: 12_340_000, currency: 'USD' })).toEqual(usd(12.34));
		expect(guessBalance({ balance_micro_usd: 12_340_000 })).toEqual(usd(12.34));
	});

	test('nothing balance-like is nothing, not zero', () => {
		expect(guessBalance({ ok: true, user: 'x' })).toBeNull();
		expect(guessBalance({ available: true })).toBeNull();
		expect(guessBalance([])).toBeNull();
		expect(guessBalance(null)).toBeNull();
	});
});

describe('guessLimits', () => {
	test('finds nested limits, and marks the one that is used up', () => {
		expect(guessLimits(kunavo)).toEqual([
			{ id: 'limit:api_key.monthly_limit', label: 'Key monthly limit', windowSeconds: 30 * DAY, usedPercent: 24.5, used: 12.25, limit: 50, unit: 'usd', resetsAt: '2026-11-01T00:00:00.000Z' },
			{ id: 'limit:account.monthly_cap', label: 'Account monthly cap', windowSeconds: 30 * DAY, usedPercent: 100, used: 200, limit: 200, unit: 'usd', resetsAt: '2026-11-01T00:00:00.000Z', exhausted: true },
		]);
	});

	test('reads a limit next to the balance, trusting what was used over what remains (AIGrow, documented)', () => {
		// The cap has $40 left, but the account only $5: `remaining` is not the cap's.
		const capped = { object: 'balance', currency: 'usd', total: 50, used: 10, remaining: 5, resets_at: 1_793_491_200 };
		expect(guessLimits(capped)).toEqual([
			{ id: 'limit:root', label: 'Spending limit', windowSeconds: null, usedPercent: 20, used: 10, limit: 50, unit: 'usd', resetsAt: new Date(1_793_491_200_000).toISOString() },
		]);
		expect(guessBalance(capped)).toEqual(usd(5));
		expect(guessLimits({ ...capped, total: null, used: null })).toEqual([]);
	});

	test('works out what was used from what remains, and looks under data', () => {
		const [window] = guessLimits({ data: { currency: 'EUR', key: { limit: 20, remaining: 5 } } });
		expect(window).toMatchObject({ id: 'limit:key', label: 'Key limit (EUR)', used: 15, limit: 20, unit: 'credits' });
	});

	test('never shows request limits, top-up settings or unnamed units as money', () => {
		expect(guessLimits({ currency: 'USD', rate_limit: { limit: 60, remaining: 59 }, daily_requests: { limit: 10, used: 1 } })).toEqual([]);
		expect(guessLimits({ auto_topup: { limit_usd: 100, spent_usd: 20 } })).toEqual([]);
		expect(guessLimits({ key: { limit: 60, used: 1 } })).toEqual([]);
	});

	test('a zero limit, or one with nothing to compare to, is not a window', () => {
		expect(guessLimits({ key: { limit_usd: 0, spent_usd: 3 } })).toEqual([]);
		expect(guessLimits({ key: { limit_usd: 10 } })).toEqual([]);
		expect(guessLimits({ currency: 'USD', total: 10, remaining: 4 })).toEqual([]);
	});
});

describe('readGuessedBalance', () => {
	const realFetch = globalThis.fetch;
	afterEach(() => { globalThis.fetch = realFetch; });

	const read = (json: unknown) => {
		globalThis.fetch = (async () => Response.json(json)) as unknown as typeof fetch;
		return readGuessedBalance('key', 'https://example.test/balance', 'Example', 'example');
	};

	test('gives the balance together with the limits', async () => {
		const answer = await read(kunavo);
		expect(answer.balances).toEqual([{ id: 'balance', label: 'Balance', amount: 9.44, currency: 'USD' }]);
		expect(answer.windows).toHaveLength(2);
		expect(answer.warning).toBeNull();
	});

	test('warns when the balance is gone even if a limit still has room', async () => {
		const answer = await read({ available_usd: 0, api_key: { monthly_limit: { limit_usd: 50, spent_usd: 5 } } });
		expect(answer.windows[0]!.usedPercent).toBe(10);
		expect(answer.warning).toContain('No balance left');
	});

	test('says so when nothing is recognised', async () => {
		await expect(read({ ok: true })).rejects.toThrow("isn't recognized yet");
	});
});

/**
 * Reads a balance response without knowing the provider: what is left to
 * spend, and the spending limits that can stop a request before the money runs
 * out. Used for every provider whose balance route has no reader of its own.
 *
 * Field names are split into what they mean and the unit they are in
 * (`available_cents`, `availableUsd` and `available_micro_usd` are all
 * "available"), so what is spendable wins over the gross balance whatever the
 * unit. Shapes checked against provider docs: Kunavo, AIGrow, ai&, TeamoRouter,
 * Impossibl, ParalonCloud. Nothing recognised reads as nothing, never as zero.
 */

import type { QuotaWindow } from '$shared/types/usage';
import { DAY, countWindow, num, toIso } from './sources';

type Json = Record<string, unknown>;

interface Money {
	amount: number;
	/** Null when the response names no currency for this number. */
	currency: string | null;
}

/** What can be spent right now, after holds. Always wins over LEFT. */
const SPENDABLE = ['available_balance', 'available', 'total_available', 'remaining_balance'];
/** What is left, possibly before holds. */
const LEFT = ['balance', 'remaining', 'current_balance', 'credit_balance', 'credits'];

const LIMIT = ['limit', 'cap', 'spend_cap', 'spend_limit', 'spending_limit', 'budget'];
const USED = ['used', 'spent', 'usage', 'spend'];
const LIMIT_LEFT = ['remaining', 'limit_remaining', 'left'];
const RESETS = ['resets_at', 'reset_at', 'renews_at'];

/** Units a field name can end in, the most telling first; a bare name comes last. */
const UNITS: Array<{ suffix: string; divisor: number; currency: string | null }> = [
	{ suffix: '_usd', divisor: 1, currency: 'USD' },
	{ suffix: '_usd_cents', divisor: 100, currency: 'USD' },
	{ suffix: '_micro_usd', divisor: 1_000_000, currency: 'USD' },
	{ suffix: '_usd_micro', divisor: 1_000_000, currency: 'USD' },
	{ suffix: '_cents', divisor: 100, currency: null },
	{ suffix: '_micro', divisor: 1_000_000, currency: null },
	{ suffix: '', divisor: 1, currency: null },
];

/** Objects whose limits count requests or tokens, or configure top-ups: not money left. */
const NOT_SPENDING = /(^|_)(rate|requests?|tokens?|rpm|tpm|auto|recharge|top_?up)(_|$)/;

/** Period names → days. In days, since `DAY` is not ready while this module loads (sources imports it in a cycle). */
const PERIODS: Array<[RegExp, number]> = [[/month/, 30], [/week/, 7], [/daily|day/, 1]];
const MAX_DEPTH = 4;

function isObject(value: unknown): value is Json {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The same object with every key in snake_case. */
function snakeKeys(source: Json): Json {
	return Object.fromEntries(Object.entries(source).map(([key, value]) => [key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(), value]));
}

function currencyOf(source: Json): string | null {
	return typeof source.currency === 'string' && source.currency ? source.currency.toUpperCase() : null;
}

/** The first of `names` present as a number, in any unit. */
function readMoney(source: Json, names: string[], inherited: string | null): Money | null {
	const currency = currencyOf(source) ?? inherited;
	for (const name of names) {
		for (const unit of UNITS) {
			const value = num(source[name + unit.suffix]);
			if (value !== null) return { amount: value / unit.divisor, currency: unit.currency ?? currency };
		}
	}
	return null;
}

function findBalance(raw: Json, inherited: string | null, depth = 0): Money | null {
	const source = snakeKeys(raw);
	const currency = currencyOf(source) ?? inherited;
	for (const names of [SPENDABLE, LEFT]) {
		const direct = readMoney(source, names, currency);
		if (direct) return direct;
		// An amount wrapped in an object: { value, currency } or { usd, credits }.
		for (const name of names) {
			const nested = source[name];
			if (!isObject(nested) || depth >= MAX_DEPTH) continue;
			const own = currencyOf(nested) ?? currency;
			const amount = num(nested.value) ?? num(nested.amount);
			if (amount !== null) return { amount, currency: own };
			const usd = num(nested.usd);
			if (usd !== null) return { amount: usd, currency: 'USD' };
			const found = findBalance(nested, own, depth + 1);
			if (found) return found;
		}
	}
	return null;
}

/** The balance in a response (also looked for under `data`), in USD unless it says otherwise. */
export function guessBalance(json: unknown): { amount: number; currency: string } | null {
	if (!isObject(json)) return null;
	const found = findBalance(json, null) ?? (isObject(json.data) ? findBalance(json.data, currencyOf(json)) : null);
	return found ? { amount: found.amount, currency: found.currency ?? 'USD' } : null;
}

/** `api_key.monthly_limit` → "Key monthly limit". */
function limitLabel(path: string[]): string {
	const words = path.map(part => (part === 'api_key' ? 'key' : part)).join(' ').replace(/_/g, ' ');
	if (!words) return 'Spending limit';
	const label = /(limit|cap|budget)$/.test(words) ? words : `${words} limit`;
	return label.charAt(0).toUpperCase() + label.slice(1);
}

/** The limit an object describes, or null when it is not one, or not about money. */
function readLimit(source: Json, path: string[], inherited: string | null): QuotaWindow | null {
	const used = readMoney(source, USED, inherited);
	// A bare `total` is a limit only next to what was used of it.
	const limit = readMoney(source, LIMIT, inherited) ?? (used ? readMoney(source, ['total'], inherited) : null);
	// Without a currency the number may count requests; it is not shown as money.
	if (!limit?.currency || limit.amount <= 0) return null;
	const left = readMoney(source, LIMIT_LEFT, inherited);
	// `used` first: what remains can also be capped by the balance (AIGrow).
	const spent = used?.amount ?? (left ? limit.amount - left.amount : null);
	if (spent === null) return null;
	const period = [...path, source.period, source.interval, source.spend_window].filter(part => typeof part === 'string').join(' ').toLowerCase();
	const days = PERIODS.find(([pattern]) => pattern.test(period))?.[1];
	const usd = limit.currency === 'USD';
	return countWindow(
		`limit:${path.join('.') || 'root'}`,
		usd ? limitLabel(path) : `${limitLabel(path)} (${limit.currency})`,
		Math.max(0, Math.round(spent * 1e6) / 1e6),
		limit.amount,
		usd ? 'usd' : 'credits',
		RESETS.map(field => toIso(source[field])).find(iso => iso !== null) ?? null,
		days ? days * DAY : null,
	);
}

/** Every spending limit in a response, wherever it is nested. */
export function guessLimits(json: unknown): QuotaWindow[] {
	const windows: QuotaWindow[] = [];
	const visit = (raw: Json, path: string[], inherited: string | null, depth: number): void => {
		const source = snakeKeys(raw);
		const currency = currencyOf(source) ?? inherited;
		const window = readLimit(source, path, currency);
		if (window) windows.push(window);
		if (depth >= MAX_DEPTH) return;
		for (const [key, value] of Object.entries(source)) {
			if (!isObject(value) || NOT_SPENDING.test(key)) continue;
			visit(value, key === 'data' ? path : [...path, key], currency, depth + 1);
		}
	};
	if (isObject(json)) visit(json, [], null, 0);
	return windows;
}

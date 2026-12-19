/**
 * Balance and plan readers for API-key providers beyond the big ones.
 *
 * Every provider here was checked: its usage / balance endpoint answered an
 * invalid key with 401 (so the route exists and takes the inference key), and
 * its response shape comes from the provider's own documentation, from
 * cc-switch (farion1231/cc-switch, src-tauri/src/services/{balance,coding_plan}.rs)
 * or from 9router (decolua/9router, open-sse/services/usage). Where a provider
 * only confirmed the route, `readGuessedBalance` reads the balance-like fields
 * it recognises and says so when it recognises none — it never invents a number.
 */

import type { QuotaBalance, QuotaStat, QuotaWindow } from '$shared/types/usage';
import { NeedsReauthError } from './credentials';
import {
	DAY,
	HOUR,
	countWindow,
	hashKey,
	nextUtcMidnight,
	num,
	parseOpenRouterKey,
	percentWindow,
	request,
	titleCase,
	toIso,
	type SourceResult,
} from './sources';

const bearer = (apiKey: string): Record<string, string> => ({ Authorization: `Bearer ${apiKey}`, Accept: 'application/json' });

function body(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function result(id: string, apiKey: string, parts: Partial<SourceResult>): SourceResult {
	return { identity: `${id}:${hashKey(apiKey)}`, plan: null, accountLabel: null, windows: [], balances: [], ...parts };
}

function money(amount: number, currency: string): string {
	return currency === 'USD' ? `$${amount.toFixed(2)}` : `${amount.toFixed(2)} ${currency}`;
}

// ============================================================================
// Families
// ============================================================================

/** Routers that copy OpenRouter's `/key` and `/credits` (Infersia, SparrowCodes, LowRouter, …). */
export async function readOpenRouterCompatible(apiKey: string, base: string, label: string, id: string): Promise<SourceResult> {
	const { body: keyBody } = await request(`${base}/key`, { headers: bearer(apiKey), label });
	let credits: Record<string, unknown> | null = null;
	try {
		credits = body(body((await request(`${base}/credits`, { headers: bearer(apiKey), label })).body).data);
	} catch {
		// `/key` alone still says what the key may spend.
	}
	const key = body(body(keyBody).data ?? keyBody);
	const parsed = parseOpenRouterKey(key, credits);
	return result(id, apiKey, { accountLabel: typeof key.label === 'string' ? key.label : null, ...parsed });
}

/**
 * Gateways built on one-api / new-api, which keep OpenAI's retired billing
 * routes: `/dashboard/billing/subscription` gives the key's quota in USD
 * (`hard_limit_usd`), `/dashboard/billing/usage` what it has used, in cents.
 */
export async function readOpenAiBilling(apiKey: string, base: string, label: string, id: string): Promise<SourceResult> {
	const sub = body((await request(`${base}/dashboard/billing/subscription`, { headers: bearer(apiKey), label })).body);
	const limit = num(sub.hard_limit_usd) ?? num(sub.system_hard_limit_usd);
	const end = new Date(Date.now() + DAY).toISOString().slice(0, 10);
	let usedUsd: number | null = null;
	try {
		const usage = body((await request(`${base}/dashboard/billing/usage?start_date=2020-01-01&end_date=${end}`, { headers: bearer(apiKey), label })).body);
		const cents = num(usage.total_usage);
		if (cents !== null) usedUsd = cents / 100;
	} catch {
		// The quota still stands on its own.
	}
	const windows: QuotaWindow[] = [];
	const balances: QuotaBalance[] = [];
	// new-api reports an unlimited key as an absurd hard limit.
	if (limit !== null && limit > 0 && limit < 1e8) {
		if (usedUsd !== null) windows.push(countWindow('quota', 'Key quota', usedUsd, limit, 'usd', toIso(sub.access_until)));
		else balances.push({ id: 'quota', label: 'Key quota', amount: limit, currency: 'USD' });
	}
	const stats: QuotaStat[] = usedUsd !== null ? [{ label: 'Used', value: money(usedUsd, 'USD') }] : [];
	if (!windows.length && !balances.length && !stats.length) throw new Error(`${label} did not report a quota for this key.`);
	return result(id, apiKey, { windows, balances, stats });
}

/** Fields that hold "what is left", most specific first, with the unit they are in. */
const BALANCE_FIELDS: Array<[string, number]> = [
	['available_balance', 1], ['availableBalance', 1], ['available', 1], ['available_usd', 1], ['balance_usd', 1], ['balance', 1],
	['remaining_balance', 1], ['remaining', 1], ['total_available', 1], ['current_balance', 1], ['credit_balance', 1],
	['credits', 1], ['available_cents', 100], ['balance_cents', 100], ['balance_micro', 1_000_000],
];

/** The first balance-like number in a response (also looked for under `data`). */
export function guessBalance(json: unknown): { amount: number; currency: string } | null {
	for (const source of [body(json), body(body(json).data)]) {
		const currency = typeof source.currency === 'string' && source.currency ? source.currency.toUpperCase() : 'USD';
		for (const [field, divisor] of BALANCE_FIELDS) {
			const value = num(source[field]);
			if (value !== null) return { amount: value / divisor, currency };
		}
	}
	return null;
}

/** A provider whose balance route exists (401 to a bad key) but whose shape no doc spells out. */
export async function readGuessedBalance(apiKey: string, url: string, label: string, id: string): Promise<SourceResult> {
	const { body: json } = await request(url, { headers: bearer(apiKey), label });
	const found = guessBalance(json);
	if (!found) throw new Error(`${label} answered, but its balance format isn't recognized yet.`);
	return result(id, apiKey, { balances: [{ id: 'balance', label: 'Balance', amount: found.amount, currency: found.currency }] });
}

// ============================================================================
// Documented, one per provider
// ============================================================================

/** AIMLAPI: GET /v2/billing → { current_balance, currency } (docs.aimlapi.com). */
export async function readAimlapi(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.aimlapi.com/v2/billing', { headers: bearer(apiKey), label: 'AIMLAPI' })).body);
	const amount = num(data.current_balance);
	if (amount === null) throw new Error('AIMLAPI did not report a balance.');
	return result('aimlapi', apiKey, { balances: [{ id: 'balance', label: 'Balance', amount, currency: 'USD' }] });
}

/** NanoGPT: POST /api/check-balance with `x-api-key` → { usd_balance, nano_balance } (docs.nano-gpt.com). */
export async function readNanoGpt(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://nano-gpt.com/api/check-balance', { method: 'POST', headers: { 'x-api-key': apiKey, Accept: 'application/json' }, label: 'NanoGPT' })).body);
	const balances: QuotaBalance[] = [];
	const usdAmount = num(data.usd_balance);
	if (usdAmount !== null) balances.push({ id: 'usd', label: 'Balance', amount: usdAmount, currency: 'USD' });
	const nano = num(data.nano_balance);
	if (nano !== null && nano > 0) balances.push({ id: 'nano', label: 'Nano balance', amount: nano, currency: 'XNO' });
	return result('nano-gpt', apiKey, { balances });
}

/** PrimaLabs: GET /v1/credits → { cap_usd, spent_usd, balance_usd } (docs.primalabs.ai). */
export async function readPrimaLabs(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.primalabs.ai/v1/credits', { headers: bearer(apiKey), label: 'PrimaLabs' })).body);
	const cap = num(data.cap_usd);
	const spent = num(data.spent_usd);
	const balance = num(data.balance_usd);
	if (cap !== null && cap > 0 && spent !== null) return result('primalabs', apiKey, { windows: [countWindow('credits', 'Credit', spent, cap, 'usd', null)] });
	return result('primalabs', apiKey, { balances: balance === null ? [] : [{ id: 'balance', label: 'Balance', amount: balance, currency: 'USD' }] });
}

/** Venice: GET /api/v1/billing/balance → USD, DIEM (with its epoch allocation) and credits (docs.venice.ai). */
export async function readVenice(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.venice.ai/api/v1/billing/balance', { headers: bearer(apiKey), label: 'Venice' })).body);
	const b = body(data.balances);
	const windows: QuotaWindow[] = [];
	const balances: QuotaBalance[] = [];
	const diem = num(b.diem);
	const allocation = num(data.diemEpochAllocation);
	if (diem !== null && allocation !== null && allocation > 0) windows.push(countWindow('diem', 'DIEM · Daily epoch', Math.max(0, allocation - diem), allocation, 'credits', nextUtcMidnight(), DAY));
	for (const [key, label, currency] of [['usd', 'Balance', 'USD'], ['bundledCredits', 'Bundled credits', 'credits'], ['earnedCredits', 'Earned credits', 'credits']] as const) {
		const amount = num(b[key]);
		if (amount !== null && (amount !== 0 || key === 'usd')) balances.push({ id: key, label, amount, currency });
	}
	const warning = data.canConsume === false ? 'No balance left. Venice refuses requests until it is topped up.' : null;
	return result('venice', apiKey, { windows, balances, warning });
}

/** OfoxAI: GET /v1/user/balance → { balance, total, used, currency } (ofox.ai/docs). */
export async function readOfox(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.ofox.ai/v1/user/balance', { headers: bearer(apiKey), label: 'OfoxAI' })).body);
	const total = num(data.total);
	const used = num(data.used);
	const currency = typeof data.currency === 'string' ? data.currency : 'USD';
	if (total !== null && total > 0 && used !== null) return result('ofox', apiKey, { windows: [countWindow('credit', 'Credit', used, total, 'usd', null)] });
	const balance = num(data.balance);
	return result('ofox', apiKey, { balances: balance === null ? [] : [{ id: 'balance', label: 'Balance', amount: balance, currency }] });
}

/** Kenari: /v1/account/balance (micro-IDR) and /v1/account/quota (plan windows in rupiah) (kenari.id/docs). */
export async function readKenari(apiKey: string): Promise<SourceResult> {
	const balances: QuotaBalance[] = [];
	const windows: QuotaWindow[] = [];
	const bal = body((await request('https://kenari.id/v1/account/balance', { headers: bearer(apiKey), label: 'Kenari' })).body);
	const available = num(bal.available_micro_idr);
	if (available !== null) balances.push({ id: 'balance', label: 'Balance', amount: available / 1_000_000, currency: 'IDR' });
	try {
		const quota = body((await request('https://kenari.id/v1/account/quota', { headers: bearer(apiKey), label: 'Kenari' })).body);
		const plan = body(quota.plan);
		const planWindows = body(plan.windows);
		for (const [key, label, seconds] of [['day', 'Daily', DAY], ['week', 'Weekly', 7 * DAY], ['month', 'Monthly', 30 * DAY]] as const) {
			const w = body(planWindows[key]);
			const budget = num(w.budget_rp);
			const used = num(w.used_rp);
			if (budget === null || used === null || budget <= 0) continue;
			const window = countWindow(key, label, used, budget, 'credits', toIso(w.resets_at), seconds);
			windows.push(window);
		}
		return result('kenari', apiKey, { plan: typeof plan.name === 'string' ? plan.name : null, windows, balances });
	} catch {
		return result('kenari', apiKey, { balances });
	}
}

/** Pareto: GET /v1/balance → { balance, currency, spend_today, spend_month, allowance_remaining } (docs.paretoinference.com). */
export async function readPareto(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.paretoinference.com/v1/balance', { headers: bearer(apiKey), label: 'Pareto' })).body);
	const currency = typeof data.currency === 'string' ? data.currency : 'USD';
	const balance = num(data.balance);
	const stats: QuotaStat[] = [];
	for (const [field, label] of [['spend_today', 'Spent today'], ['spend_month', 'Spent this month']] as const) {
		const amount = num(data[field]);
		if (amount !== null) stats.push({ label, value: money(amount, currency) });
	}
	const allowance = num(data.allowance_remaining);
	const balances: QuotaBalance[] = balance === null ? [] : [{ id: 'balance', label: 'Balance', amount: balance, currency }];
	if (allowance !== null) balances.push({ id: 'allowance', label: 'Plan allowance left', amount: allowance, currency });
	return result('pareto', apiKey, { balances, stats });
}

/** Powerspring: GET /v1/balance → { available, reserved, currency, credits_expire_at, is_available } (EUR). */
export async function readPowerspring(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.powerspring.eu/v1/balance', { headers: bearer(apiKey), label: 'Powerspring' })).body);
	const available = num(data.available);
	const currency = typeof data.currency === 'string' ? data.currency : 'EUR';
	const expires = toIso(data.credits_expire_at);
	const stats: QuotaStat[] = expires ? [{ label: 'Credits expire', value: new Date(expires).toISOString().slice(0, 10) }] : [];
	return result('powerspring', apiKey, {
		balances: available === null ? [] : [{ id: 'balance', label: 'Balance', amount: available, currency }],
		stats,
		warning: data.is_available === false ? 'No credit left. Requests are refused until it is topped up.' : null,
	});
}

/** Boundless: GET /v1/credits → { balance, total_credits, total_spent, key: { spent, limit } }. */
export async function readBoundless(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.inference.boundless.network/v1/credits', { headers: bearer(apiKey), label: 'Boundless' })).body);
	const windows: QuotaWindow[] = [];
	const balances: QuotaBalance[] = [];
	const total = num(data.total_credits);
	const spent = num(data.total_spent);
	if (total !== null && total > 0 && spent !== null) windows.push(countWindow('credits', 'Team credit', spent, total, 'usd', null));
	else if (num(data.balance) !== null) balances.push({ id: 'balance', label: 'Balance', amount: num(data.balance)!, currency: 'USD' });
	const key = body(data.key);
	const keyLimit = num(key.limit);
	if (keyLimit !== null && keyLimit > 0) windows.push(countWindow('key', 'Key budget', num(key.spent) ?? 0, keyLimit, 'usd', null));
	return result('boundless', apiKey, { windows, balances });
}

/** CoralBricks: GET /v1/quota → { balance, currency }. */
export async function readCoralBricks(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://inference.coralbricks.ai/v1/quota', { headers: bearer(apiKey), label: 'CoralBricks' })).body);
	const amount = num(data.balance);
	return result('coralbricks', apiKey, { balances: amount === null ? [] : [{ id: 'balance', label: 'Balance', amount, currency: typeof data.currency === 'string' ? data.currency : 'USD' }] });
}

/** CrossModel: GET /v1/credits → { balance_micro, currency }. */
export async function readCrossModel(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.crossmodel.ai/v1/credits', { headers: bearer(apiKey), label: 'CrossModel' })).body);
	const micro = num(data.balance_micro);
	return result('crossmodel', apiKey, { balances: micro === null ? [] : [{ id: 'balance', label: 'Balance', amount: micro / 1_000_000, currency: typeof data.currency === 'string' ? data.currency : 'USD' }] });
}

/** Hyper (Charm): GET /v1/credits → { balance } in Hypercredits, refreshed weekly on plans. */
export async function readHyper(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://hyper.charm.land/v1/credits', { headers: bearer(apiKey), label: 'Hyper' })).body);
	const amount = num(data.balance);
	return result('hyper', apiKey, { balances: amount === null ? [] : [{ id: 'balance', label: 'Hypercredits', amount, currency: 'credits' }] });
}

/**
 * LLM Gateway: GET /v1/key → key spend and limit, plus the dev plan's monthly,
 * weekly premium and daily credit windows (docs.llmgateway.io).
 */
export async function readLlmGateway(apiKey: string): Promise<SourceResult> {
	const data = body(body((await request('https://api.llmgateway.io/v1/key', { headers: bearer(apiKey), label: 'LLM Gateway' })).body).data);
	const windows: QuotaWindow[] = [];
	const limit = num(data.limit);
	if (limit !== null && limit > 0) windows.push(countWindow('key', 'Key limit', num(data.usage) ?? 0, limit, 'usd', null));
	const monthly = num(data.devPlanCreditsLimit);
	if (monthly !== null && monthly > 0) windows.push(countWindow('plan', 'Plan credits · Monthly', num(data.devPlanCreditsUsed) ?? 0, monthly, 'usd', null, 30 * DAY));
	const weekly = num(data.devPlanPremiumWeeklyLimit);
	if (weekly !== null && weekly > 0) windows.push(countWindow('premium', 'Premium · Weekly', num(data.devPlanPremiumCreditsUsed) ?? 0, weekly, 'usd', toIso(data.devPlanPremiumWeekResetsAt), 7 * DAY));
	const daily = num(data.devPlanDailyLimit);
	if (daily !== null && daily > 0) windows.push(countWindow('daily', 'Daily', num(data.devPlanDailyCreditsUsed) ?? 0, daily, 'usd', toIso(data.devPlanDayResetsAt), DAY));
	const plan = typeof data.devPlan === 'string' && data.devPlan !== 'none' ? titleCase(data.devPlan) : null;
	return result('llmgateway', apiKey, { plan, accountLabel: typeof data.label === 'string' ? data.label : null, windows });
}

/** Vercel AI Gateway: GET /v1/credits → { balance, total_used } (vercel.com/docs/ai-gateway). */
export async function readVercelGateway(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://ai-gateway.vercel.sh/v1/credits', { headers: bearer(apiKey), label: 'Vercel AI Gateway' })).body);
	const balance = num(data.balance);
	const used = num(data.total_used);
	return result('vercel', apiKey, {
		balances: balance === null ? [] : [{ id: 'balance', label: 'Credits', amount: balance, currency: 'USD' }],
		stats: used === null ? [] : [{ label: 'Used to date', value: money(used, 'USD') }],
	});
}

/** SiliconFlow (China): GET /v1/user/info → data.totalBalance in CNY. The international host retired this route (410). */
export async function readSiliconFlow(apiKey: string): Promise<SourceResult> {
	const data = body(body((await request('https://api.siliconflow.cn/v1/user/info', { headers: bearer(apiKey), label: 'SiliconFlow' })).body).data);
	const total = num(data.totalBalance);
	const charged = num(data.chargeBalance);
	const balances: QuotaBalance[] = [];
	if (total !== null) balances.push({ id: 'balance', label: 'Balance', amount: total, currency: 'CNY' });
	if (charged !== null && total !== null && charged !== total) balances.push({ id: 'charged', label: 'Topped up', amount: charged, currency: 'CNY' });
	return result('siliconflow', apiKey, { balances, accountLabel: typeof data.name === 'string' ? data.name : null });
}

/** StepFun: GET /v1/accounts → { balance, total_cash_balance, total_voucher_balance } (platform.stepfun docs). */
export async function readStepFun(apiKey: string, global: boolean): Promise<SourceResult> {
	const data = body((await request(`https://api.stepfun.${global ? 'ai' : 'com'}/v1/accounts`, { headers: bearer(apiKey), label: 'StepFun' })).body);
	const currency = global ? 'USD' : 'CNY';
	const balances: QuotaBalance[] = [];
	const balance = num(data.balance);
	if (balance !== null) balances.push({ id: 'balance', label: 'Balance', amount: balance, currency });
	const voucher = num(data.total_voucher_balance);
	if (voucher !== null && voucher > 0) balances.push({ id: 'voucher', label: 'Vouchers', amount: voucher, currency });
	return result('stepfun', apiKey, { balances });
}

/** Novita: GET /v3/user/balance → availableBalance in 1/10000 USD. */
export async function readNovita(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.novita.ai/v3/user/balance', { headers: bearer(apiKey), label: 'Novita AI' })).body);
	const available = num(data.availableBalance);
	if (available === null) throw new Error('Novita AI did not report a balance.');
	return result('novita', apiKey, { balances: [{ id: 'balance', label: 'Balance', amount: available / 10_000, currency: 'USD' }] });
}

/** Xiaomi MiMo: GET /v1/platform/balance → balance_infos[] (total_available − frozen_balance). */
export async function readMimo(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.xiaomimimo.com/v1/platform/balance', { headers: bearer(apiKey), label: 'Xiaomi MiMo' })).body);
	const infos = Array.isArray(data.balance_infos) ? data.balance_infos as Array<Record<string, unknown>> : [];
	const balances = infos
		.map(info => ({ currency: String(info.currency ?? 'CNY').toUpperCase(), total: num(info.total_available), frozen: num(info.frozen_balance) ?? 0 }))
		.filter(info => info.total !== null)
		.map(info => ({ id: `balance_${info.currency}`, label: 'Balance', amount: info.total! - info.frozen, currency: info.currency }));
	return result('mimo', apiKey, { balances });
}

/** Xiaomi MiMo Token Plan: GET /v1/platform/token_plan → quota { total_credits, used_credits, period.end_at }. */
export async function readMimoTokenPlan(apiKey: string, region: 'cn' | 'sgp' | 'ams'): Promise<SourceResult> {
	const data = body((await request(`https://token-plan-${region}.xiaomimimo.com/v1/platform/token_plan`, { headers: bearer(apiKey), label: 'Xiaomi MiMo Token Plan' })).body);
	const quota = body(data.quota);
	const total = num(quota.total_credits);
	if (total === null || total <= 0) throw new Error('The MiMo Token Plan did not report a quota.');
	const used = num(quota.used_credits) ?? (num(quota.remaining_credits) !== null ? total - num(quota.remaining_credits)! : 0);
	return result('mimo-token-plan', apiKey, { windows: [countWindow('plan', 'Plan credits', used, total, 'credits', toIso(body(quota.period).end_at))] });
}

/**
 * Z.ai / Zhipu pay-as-you-go balance: /api/biz/account/query-customer-account-report.
 * Undocumented, but open to the inference key (cc-switch verified it on the
 * China site); answers 200 with `success: false` for a bad key.
 */
export async function readZhipuBalance(apiKey: string, china: boolean): Promise<SourceResult> {
	const host = china ? 'https://open.bigmodel.cn' : 'https://api.z.ai';
	const data = body((await request(`${host}/api/biz/account/query-customer-account-report`, { headers: { Authorization: apiKey, Accept: 'application/json', 'Accept-Language': 'en-US,en' }, label: china ? 'Zhipu AI' : 'Z.ai' })).body);
	if (data.success === false) {
		const code = num(data.code);
		const message = typeof data.msg === 'string' ? data.msg : 'The balance could not be read.';
		if (code === 401) throw new NeedsReauthError(`${china ? 'Zhipu AI' : 'Z.ai'} rejected the API key. ${message}`);
		throw new Error(message);
	}
	const account = body(data.data ?? data);
	const amount = num(account.availableBalance) ?? num(account.balance);
	return result(china ? 'zhipu' : 'zai', apiKey, { balances: amount === null ? [] : [{ id: 'balance', label: 'Balance', amount, currency: china ? 'CNY' : 'USD' }] });
}

/** Mistral: GET /v1/billing/budget → api_budget / vibe_budget { initial_budget, usage_percentage, reset_at } (docs.mistral.ai). */
export async function readMistral(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.mistral.ai/v1/billing/budget', { headers: bearer(apiKey), label: 'Mistral' })).body);
	const windows: QuotaWindow[] = [];
	for (const [key, label] of [['api_budget', 'API budget'], ['vibe_budget', 'Vibe budget']] as const) {
		const budget = body(data[key]);
		const used = num(budget.usage_percentage);
		const initial = num(budget.initial_budget);
		if (used === null) continue;
		const window = percentWindow(key, `${label} · Monthly`, used, toIso(budget.reset_at), 30 * DAY);
		if (initial !== null && initial > 0) {
			window.limit = initial;
			window.used = Math.round(initial * used) / 100;
			window.unit = 'usd';
		}
		windows.push(window);
	}
	if (!windows.length) throw new Error('Mistral did not report a budget for this key.');
	return result('mistral', apiKey, { windows });
}

/** Synthetic: GET /v2/quotas → subscription and hourly search request buckets, weekly credit pool (verified by 9router). */
export async function readSynthetic(apiKey: string): Promise<SourceResult> {
	const data = body((await request('https://api.synthetic.new/v2/quotas', { headers: bearer(apiKey), label: 'Synthetic' })).body);
	const windows: QuotaWindow[] = [];
	const sub = body(data.subscription);
	const subLimit = num(sub.limit);
	if (subLimit !== null && subLimit > 0) windows.push(countWindow('subscription', 'Subscription requests', num(sub.requests) ?? 0, subLimit, 'requests', toIso(sub.renewsAt)));
	const search = body(body(data.search).hourly);
	const searchLimit = num(search.limit);
	if (searchLimit !== null && searchLimit > 0) windows.push(countWindow('search', 'Search · Hourly', num(search.requests) ?? 0, searchLimit, 'requests', toIso(search.renewsAt), HOUR));
	const weekly = body(data.planWeeklyLimit);
	const remaining = num(weekly.percentRemaining);
	if (remaining !== null) windows.push(percentWindow('weekly', 'Weekly credits', 100 - remaining, toIso(weekly.nextRegenAt), 7 * DAY));
	return result('synthetic', apiKey, { plan: 'Synthetic', windows });
}

/** Command Code: /alpha/whoami → org; /alpha/billing/credits → credits and 5-hour / weekly windows (the CLI's own routes, read by 9router). */
export async function readCommandCode(apiKey: string): Promise<SourceResult> {
	const base = 'https://api.commandcode.ai';
	const who = body((await request(`${base}/alpha/whoami?limits=1`, { headers: bearer(apiKey), label: 'Command Code' })).body);
	const orgId = body(who.org).id;
	const query = typeof orgId === 'string' ? `?orgId=${encodeURIComponent(orgId)}` : '';
	const credits = body((await request(`${base}/alpha/billing/credits${query}`, { headers: bearer(apiKey), label: 'Command Code' })).body);
	const windows: QuotaWindow[] = [];
	const limits = body(credits.windowLimits);
	for (const [key, label, seconds] of [['fiveHour', 'Session (5h)', 5 * HOUR], ['weekly', 'Weekly', 7 * DAY]] as const) {
		const w = body(limits[key]);
		const cap = num(w.cap);
		if (cap !== null && cap > 0) windows.push(countWindow(key, label, num(w.used) ?? 0, cap, 'credits', toIso(w.resetAt), seconds));
	}
	const c = body(credits.credits);
	const left = (num(c.monthlyCredits) ?? 0) + (num(c.purchasedCredits) ?? 0) + (num(c.freeCredits) ?? 0);
	return result('commandcode', apiKey, { windows, balances: [{ id: 'credits', label: 'Credits', amount: left, currency: 'USD' }] });
}

/**
 * Cline account (Sign in with Cline): plan windows from
 * /api/v1/users/me/plan/usage-limits, credit balance from
 * /api/v1/users/{id}/balance in cents (the Cline extension shows `balance / 100`).
 */
export async function readCline(token: string): Promise<SourceResult> {
	const base = 'https://api.cline.bot/api/v1';
	// Cline wraps answers as { success, data }, as its own SDK unwraps them.
	const get = async (path: string): Promise<Record<string, unknown>> => {
		const json = body((await request(`${base}${path}`, { headers: bearer(token), label: 'Cline' })).body);
		if (typeof json.success !== 'boolean') return json;
		if (!json.success) throw new Error(typeof json.error === 'string' ? json.error : 'Cline account request failed.');
		return body(json.data);
	};
	const me = await get('/users/me');
	const userId = typeof me.id === 'string' ? me.id : null;
	const windows: QuotaWindow[] = [];
	const balances: QuotaBalance[] = [];
	try {
		const limits = (await get('/users/me/plan/usage-limits')).limits;
		for (const limit of Array.isArray(limits) ? limits as Array<Record<string, unknown>> : []) {
			const used = num(limit.percentUsed);
			const type = String(limit.type ?? '');
			if (used === null) continue;
			const [label, seconds] = type === 'five_hour' ? ['Session (5h)', 5 * HOUR] : type === 'weekly' ? ['Weekly', 7 * DAY] : type === 'monthly' ? ['Monthly', 30 * DAY] : [titleCase(type), null];
			windows.push(percentWindow(type || 'limit', label, used, toIso(limit.resetsAt), seconds));
		}
	} catch {
		// No plan on this account: credits only.
	}
	if (userId) {
		try {
			const bal = await get(`/users/${encodeURIComponent(userId)}/balance`);
			const cents = num(bal.balance);
			if (cents !== null) balances.push({ id: 'credits', label: 'Credits', amount: cents / 100, currency: 'USD' });
		} catch {
			// The plan windows still stand.
		}
	}
	return {
		identity: userId ? `cline:${userId}` : `cline:${hashKey(token)}`,
		plan: null,
		accountLabel: typeof me.email === 'string' ? me.email : null,
		windows,
		balances,
	};
}

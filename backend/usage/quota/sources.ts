/**
 * Quota sources — one reader per provider service.
 *
 * Each reader calls the provider's own usage/quota/balance endpoint and turns
 * the answer into windows (a 5-hour session, a week, a month, a daily request
 * cap…) and balances. One fixed endpoint per source, no fallbacks between
 * sources: the numbers shown are always the provider's.
 *
 * Endpoints were checked against live accounts where an account existed
 * (Claude, ChatGPT, Copilot, OpenRouter, Ollama Cloud) and otherwise follow
 * the response shapes 9router (decolua/9router, open-sse/services/usage) reads.
 *
 * Parsers are exported separately from the fetches so tests can feed them
 * recorded responses.
 */

import { createHash } from 'crypto';
import type { QuotaBalance, QuotaSourceId, QuotaStat, QuotaWindow } from '$shared/types/usage';
import { NeedsReauthError, decodeJwt, type QuotaCredential } from './credentials';

export interface SourceResult {
	/** Remote identity — same account seen through another engine → same value. */
	identity: string | null;
	plan: string | null;
	accountLabel: string | null;
	windows: QuotaWindow[];
	balances: QuotaBalance[];
	stats?: QuotaStat[];
	warning?: string | null;
	message?: string | null;
}

/** The provider asked us to slow down; try again after `retryAt`. */
export class RateLimitedError extends Error {
	constructor(message: string, readonly retryAt: number) {
		super(message);
	}
}

const TIMEOUT_MS = 20_000;
export const HOUR = 3600;
export const DAY = 24 * HOUR;

// ============================================================================
// Helpers
// ============================================================================

export function num(value: unknown): number | null {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
	return null;
}

export function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, value));
}

/** ISO time from seconds, milliseconds or an ISO string. */
export function toIso(value: unknown): string | null {
	if (value === null || value === undefined || value === '') return null;
	if (typeof value === 'number' && Number.isFinite(value)) {
		if (value <= 0) return null;
		return new Date(value < 1e12 ? value * 1000 : value).toISOString();
	}
	if (typeof value === 'string') {
		const asNumber = Number(value);
		if (Number.isFinite(asNumber) && value.trim() !== '') return toIso(asNumber);
		const parsed = Date.parse(value);
		return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
	}
	return null;
}

/** "Session (5h)", "Daily", "Weekly", "Monthly", or the length itself. */
export function windowLabel(seconds: number | null): string {
	if (!seconds) return 'Limit';
	if (seconds <= 5 * HOUR + 60 && seconds >= 5 * HOUR - 60) return 'Session (5h)';
	if (seconds === DAY) return 'Daily';
	if (seconds === 7 * DAY) return 'Weekly';
	if (seconds >= 28 * DAY && seconds <= 31 * DAY) return 'Monthly';
	if (seconds < DAY) return `${Math.round(seconds / HOUR)}-hour`;
	return `${Math.round(seconds / DAY)}-day`;
}

export function hashKey(value: string): string {
	return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function titleCase(value: string): string {
	return value.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b\w/g, c => c.toUpperCase());
}

export function percentWindow(id: string, label: string, usedPercent: number, resetsAt: string | null, windowSeconds: number | null = null, exhausted?: boolean): QuotaWindow {
	const used = clampPercent(usedPercent);
	return {
		id, label, windowSeconds,
		usedPercent: used,
		used: null, limit: null, unit: 'percent',
		resetsAt,
		...(exhausted || used >= 100 ? { exhausted: true } : {}),
	};
}

export function countWindow(id: string, label: string, used: number, limit: number, unit: QuotaWindow['unit'], resetsAt: string | null, windowSeconds: number | null = null): QuotaWindow {
	return {
		id, label, windowSeconds,
		usedPercent: limit > 0 ? clampPercent((used / limit) * 100) : null,
		used, limit, unit,
		resetsAt,
		...(limit > 0 && used >= limit ? { exhausted: true } : {}),
	};
}

/** Next 00:00 UTC — when daily caps that do not say otherwise reset. */
export function nextUtcMidnight(now = Date.now()): string {
	const date = new Date(now);
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)).toISOString();
}

export async function request(url: string, init: RequestInit & { label: string; authFailure?: (status: number, text: string) => boolean }): Promise<{ status: number; body: unknown; text: string }> {
	let response: Response;
	let text: string;
	try {
		response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
		text = await response.text();
	} catch (error) {
		const name = (error as { name?: string } | null)?.name;
		if (name === 'TimeoutError' || name === 'AbortError') throw new Error(`${init.label} did not answer in time.`);
		throw new Error(`Could not reach ${init.label}.`);
	}
	let body: unknown = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = null;
	}
	if (response.status === 401 || response.status === 403 || init.authFailure?.(response.status, text)) {
		throw new NeedsReauthError(`${init.label} rejected the credential (${response.status}). ${errorText(body, text)}`.trim());
	}
	if (response.status === 429) {
		const retryAfter = num(response.headers.get('retry-after'));
		throw new RateLimitedError(`${init.label} is rate limiting usage reads.`, Date.now() + (retryAfter ? retryAfter * 1000 : 3 * 60_000));
	}
	if (!response.ok) {
		throw new Error(`${init.label} usage request failed (${response.status}). ${errorText(body, text)}`.trim());
	}
	return { status: response.status, body, text };
}

function errorText(body: unknown, text: string): string {
	const b = body as { error?: unknown; message?: unknown; detail?: unknown } | null;
	const fromError = typeof b?.error === 'string' ? b.error : (b?.error as { message?: unknown } | undefined)?.message;
	const message = [fromError, b?.message, b?.detail].find(v => typeof v === 'string' && v) as string | undefined;
	return (message ?? text).slice(0, 160);
}

// ============================================================================
// Claude
// ============================================================================

const CLAUDE_HEADERS = (token: string): Record<string, string> => ({
	Authorization: `Bearer ${token}`,
	'anthropic-beta': 'oauth-2025-04-20',
	Accept: 'application/json',
	'User-Agent': 'claude-cli/2.1.0 (external, cli)',
});

export function parseClaudeUsage(data: Record<string, unknown>): { windows: QuotaWindow[]; balances: QuotaBalance[] } {
	const windows: QuotaWindow[] = [];
	const window = (key: string): { utilization?: unknown; resets_at?: unknown } | null => {
		const value = data[key];
		return value && typeof value === 'object' ? value as { utilization?: unknown; resets_at?: unknown } : null;
	};

	const fiveHour = window('five_hour');
	const fiveHourUsed = num(fiveHour?.utilization);
	if (fiveHourUsed !== null) windows.push(percentWindow('five_hour', 'Session (5h)', fiveHourUsed, toIso(fiveHour?.resets_at), 5 * HOUR));

	const sevenDay = window('seven_day');
	const sevenDayUsed = num(sevenDay?.utilization);
	if (sevenDayUsed !== null) windows.push(percentWindow('seven_day', 'Weekly', sevenDayUsed, toIso(sevenDay?.resets_at), 7 * DAY));

	for (const key of Object.keys(data)) {
		if (!key.startsWith('seven_day_') || key === 'seven_day') continue;
		const scoped = window(key);
		const used = num(scoped?.utilization);
		if (used === null) continue;
		windows.push(percentWindow(key, `Weekly · ${titleCase(key.slice('seven_day_'.length))}`, used, toIso(scoped?.resets_at), 7 * DAY));
	}

	// Model-scoped weekly limits (e.g. Fable) arrive in `limits`, not as seven_day_* keys.
	if (Array.isArray(data.limits)) {
		for (const limit of data.limits as Array<Record<string, unknown>>) {
			if (limit?.kind !== 'weekly_scoped') continue;
			const model = String((limit.scope as { model?: { display_name?: unknown } } | undefined)?.model?.display_name ?? '').trim();
			const used = num(limit.percent);
			if (!model || used === null) continue;
			const id = `weekly_${model.toLowerCase().replace(/\s+/g, '_')}`;
			if (windows.some(w => w.id === id || w.label === `Weekly · ${model}`)) continue;
			windows.push(percentWindow(id, `Weekly · ${model}`, used, toIso(limit.resets_at), 7 * DAY));
		}
	}

	// Pay-as-you-go beyond the plan, in cents.
	const extra = data.extra_usage as { is_enabled?: unknown; monthly_limit?: unknown; used_credits?: unknown } | null | undefined;
	if (extra?.is_enabled === true) {
		const limit = num(extra.monthly_limit);
		const used = num(extra.used_credits) ?? 0;
		if (limit !== null && limit > 0) {
			windows.push(countWindow('extra_usage', 'Extra usage', used / 100, limit / 100, 'usd', null));
		}
	}
	return { windows, balances: [] };
}

function claudePlan(profile: Record<string, unknown> | null): string | null {
	const account = profile?.account as Record<string, unknown> | undefined;
	const org = profile?.organization as Record<string, unknown> | undefined;
	const tier = typeof org?.rate_limit_tier === 'string' ? org.rate_limit_tier : '';
	const max = /max_(\d+)x/i.exec(tier);
	if (account?.has_claude_max === true || /max/i.test(String(org?.organization_type ?? ''))) return max ? `Max ${max[1]}x` : 'Max';
	if (account?.has_claude_pro === true || /pro/i.test(String(org?.organization_type ?? ''))) return 'Pro';
	const type = typeof org?.organization_type === 'string' ? org.organization_type : null;
	return type ? titleCase(type.replace(/^claude_/, '')) : null;
}

export async function readClaude(cred: Extract<QuotaCredential, { kind: 'claude' }>): Promise<SourceResult> {
	const usage = await request('https://api.anthropic.com/api/oauth/usage', { headers: CLAUDE_HEADERS(cred.accessToken), label: 'Claude' });
	let profile: Record<string, unknown> | null = null;
	try {
		profile = (await request('https://api.anthropic.com/api/oauth/profile', { headers: CLAUDE_HEADERS(cred.accessToken), label: 'Claude' })).body as Record<string, unknown>;
	} catch {
		// Identity and plan are a nicety; the limits stand on their own.
	}
	const account = profile?.account as Record<string, unknown> | undefined;
	const uuid = typeof account?.uuid === 'string' ? account.uuid : null;
	return {
		identity: uuid ? `claude:${uuid}` : null,
		plan: claudePlan(profile),
		accountLabel: typeof account?.email_address === 'string' ? account.email_address : null,
		...parseClaudeUsage((usage.body ?? {}) as Record<string, unknown>),
	};
}

// ============================================================================
// ChatGPT (Codex, and ChatGPT sign-ins in Pi / Cline)
// ============================================================================

interface ChatGptWindow { used_percent?: unknown; limit_window_seconds?: unknown; reset_at?: unknown; reset_after_seconds?: unknown }
interface ChatGptLimit { limit_reached?: unknown; primary_window?: ChatGptWindow | null; secondary_window?: ChatGptWindow | null }

function chatGptWindows(prefixId: string, prefixLabel: string, limit: ChatGptLimit | null | undefined): QuotaWindow[] {
	if (!limit) return [];
	const out: QuotaWindow[] = [];
	for (const [slot, window] of [['primary', limit.primary_window], ['secondary', limit.secondary_window]] as const) {
		if (!window) continue;
		const used = num(window.used_percent);
		if (used === null) continue;
		const seconds = num(window.limit_window_seconds);
		const resetAfter = num(window.reset_after_seconds);
		const resetsAt = toIso(window.reset_at) ?? (resetAfter !== null ? new Date(Date.now() + resetAfter * 1000).toISOString() : null);
		const label = prefixLabel ? `${prefixLabel} · ${windowLabel(seconds)}` : windowLabel(seconds);
		out.push(percentWindow(`${prefixId}${slot}`, label, used, resetsAt, seconds, limit.limit_reached === true && used >= 100));
	}
	return out;
}

export function parseChatGptUsage(data: Record<string, unknown>): { windows: QuotaWindow[]; balances: QuotaBalance[] } {
	const windows = chatGptWindows('', '', data.rate_limit as ChatGptLimit | null);

	if (Array.isArray(data.additional_rate_limits)) {
		for (const entry of data.additional_rate_limits as Array<Record<string, unknown>>) {
			const name = String(entry.limit_name ?? entry.metered_feature ?? entry.id ?? '').trim();
			if (!name) continue;
			const limit = (entry.rate_limit ?? entry) as ChatGptLimit;
			windows.push(...chatGptWindows(`${name}_`, titleCase(name), limit));
		}
	}
	windows.push(...chatGptWindows('code_review_', 'Code review', data.code_review_rate_limit as ChatGptLimit | null));

	const balances: QuotaBalance[] = [];
	const credits = data.credits as { has_credits?: unknown; unlimited?: unknown; balance?: unknown } | null | undefined;
	const balance = num(credits?.balance);
	if (credits?.has_credits === true && balance !== null) {
		balances.push({ id: 'credits', label: 'Credits', amount: balance, currency: 'credits' });
	}
	return { windows, balances };
}

export async function readChatGpt(cred: Extract<QuotaCredential, { kind: 'chatgpt' }>): Promise<SourceResult> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${cred.accessToken}`,
		Accept: 'application/json',
		'User-Agent': 'codex_cli_rs/0.1.0',
	};
	if (cred.accountId) headers['ChatGPT-Account-Id'] = cred.accountId;
	const { body } = await request('https://chatgpt.com/backend-api/wham/usage', { headers, label: 'ChatGPT' });
	const data = (body ?? {}) as Record<string, unknown>;
	const claims = decodeJwt(cred.accessToken)?.['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
	const userId = (typeof data.user_id === 'string' ? data.user_id : null) ?? (typeof claims?.chatgpt_user_id === 'string' ? claims.chatgpt_user_id : null);
	const accountId = (typeof data.account_id === 'string' ? data.account_id : null) ?? cred.accountId;
	return {
		identity: userId ? `chatgpt:${userId}:${accountId ?? ''}` : null,
		plan: typeof data.plan_type === 'string' ? titleCase(data.plan_type) : null,
		accountLabel: typeof data.email === 'string' ? data.email : null,
		...parseChatGptUsage(data),
	};
}

// ============================================================================
// GitHub Copilot
// ============================================================================

const COPILOT_QUOTAS: Array<[string, string]> = [
	['premium_interactions', 'Premium requests'],
	['chat', 'Chat'],
	['completions', 'Completions'],
];

export function parseCopilotUser(data: Record<string, unknown>): { windows: QuotaWindow[]; balances: QuotaBalance[] } {
	const windows: QuotaWindow[] = [];
	const resetsAt = toIso(data.quota_reset_date_utc ?? data.quota_reset_date ?? data.limited_user_reset_date);
	const snapshots = data.quota_snapshots as Record<string, Record<string, unknown>> | undefined;

	if (snapshots) {
		for (const [key, label] of COPILOT_QUOTAS) {
			const q = snapshots[key];
			if (!q) continue;
			if (q.unlimited === true) {
				windows.push({ id: key, label, windowSeconds: null, usedPercent: null, used: null, limit: null, unit: 'requests', resetsAt, unlimited: true });
				continue;
			}
			const entitlement = num(q.entitlement) ?? 0;
			// Not part of the plan (e.g. premium requests on Copilot Free) — nothing to show.
			if (entitlement <= 0) continue;
			const remaining = num(q.remaining) ?? num(q.quota_remaining) ?? entitlement;
			const window = countWindow(key, label, Math.max(0, entitlement - remaining), entitlement, 'requests', resetsAt);
			const percentRemaining = num(q.percent_remaining);
			if (percentRemaining !== null) window.usedPercent = clampPercent(100 - percentRemaining);
			windows.push(window);
		}
	} else if (data.monthly_quotas && typeof data.monthly_quotas === 'object') {
		const totals = data.monthly_quotas as Record<string, unknown>;
		const used = (data.limited_user_quotas ?? {}) as Record<string, unknown>;
		for (const [key, label] of COPILOT_QUOTAS) {
			const limit = num(totals[key]);
			if (!limit) continue;
			// `limited_user_quotas` counts what is LEFT for the month.
			const remaining = num(used[key]) ?? limit;
			windows.push(countWindow(key, label, Math.max(0, limit - remaining), limit, 'requests', resetsAt));
		}
	}
	return { windows, balances: [] };
}

export async function readCopilot(cred: Extract<QuotaCredential, { kind: 'github' }>): Promise<SourceResult> {
	const host = cred.enterpriseDomain ? `https://api.${cred.enterpriseDomain.replace(/^https?:\/\//, '').replace(/\/.*$/, '')}` : 'https://api.github.com';
	const { body } = await request(`${host}/copilot_internal/user`, {
		headers: {
			Authorization: `token ${cred.token}`,
			Accept: 'application/json',
			'User-Agent': 'GitHubCopilotChat/0.26.7',
			'Editor-Version': 'vscode/1.100.0',
			'Editor-Plugin-Version': 'copilot-chat/0.26.7',
			'X-GitHub-Api-Version': '2025-04-01',
		},
		label: 'GitHub Copilot',
	});
	const data = (body ?? {}) as Record<string, unknown>;
	const login = typeof data.login === 'string' ? data.login : null;
	const plan = [data.copilot_plan, data.access_type_sku].find(v => typeof v === 'string' && v) as string | undefined;
	return {
		identity: login ? `github-copilot:${login}` : null,
		plan: plan ? titleCase(plan) : null,
		accountLabel: login,
		...parseCopilotUser(data),
	};
}

// ============================================================================
// OpenRouter
// ============================================================================

const RESET_SECONDS: Record<string, number> = { daily: DAY, weekly: 7 * DAY, monthly: 30 * DAY };

export function parseOpenRouterKey(key: Record<string, unknown>, credits: Record<string, unknown> | null): { windows: QuotaWindow[]; balances: QuotaBalance[]; stats: QuotaStat[] } {
	const windows: QuotaWindow[] = [];
	const limit = num(key.limit);
	if (limit !== null && limit > 0) {
		const reset = typeof key.limit_reset === 'string' ? key.limit_reset : null;
		const remaining = num(key.limit_remaining);
		const used = remaining !== null ? Math.max(0, limit - remaining) : (num(key.usage) ?? 0);
		windows.push(countWindow('key_limit', reset ? `Key limit · ${titleCase(reset)}` : 'Key limit', used, limit, 'usd', null, reset ? RESET_SECONDS[reset] ?? null : null));
	}
	const free = key.free_model_daily_requests as { used?: unknown; limit?: unknown } | undefined;
	const freeLimit = num(free?.limit);
	if (freeLimit !== null && freeLimit > 0) {
		windows.push(countWindow('free_daily', 'Free model requests · Daily', num(free?.used) ?? 0, freeLimit, 'requests', nextUtcMidnight(), DAY));
	}

	const balances: QuotaBalance[] = [];
	const total = num(credits?.total_credits);
	const spent = num(credits?.total_usage);
	// An account that never bought credits has nothing to show a balance of
	// (its free-tier spend would read as a negative balance).
	if (total !== null && total > 0 && spent !== null) {
		balances.push({ id: 'credits', label: 'Credits', amount: Math.round((total - spent) * 100) / 100, currency: 'USD' });
	}

	// What this key spent, as OpenRouter counts it.
	const stats: QuotaStat[] = [];
	for (const [field, label] of [['usage_daily', 'Spent today'], ['usage_weekly', 'Spent this week'], ['usage_monthly', 'Spent this month']] as const) {
		const amount = num(key[field]);
		if (amount !== null) stats.push({ label, value: `$${amount.toFixed(2)}` });
	}
	return { windows, balances, stats };
}

export async function readOpenRouter(apiKey: string): Promise<SourceResult> {
	const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
	const { body } = await request('https://openrouter.ai/api/v1/key', { headers, label: 'OpenRouter' });
	const key = ((body as { data?: unknown } | null)?.data ?? {}) as Record<string, unknown>;
	let credits: Record<string, unknown> | null = null;
	try {
		const res = await request('https://openrouter.ai/api/v1/credits', { headers, label: 'OpenRouter' });
		credits = ((res.body as { data?: unknown } | null)?.data ?? null) as Record<string, unknown> | null;
	} catch {
		// Some keys may not read account credits; the key's own limits still show.
	}
	return {
		identity: `openrouter:${hashKey(apiKey)}`,
		plan: key.is_free_tier === true ? 'Free tier' : null,
		accountLabel: typeof key.label === 'string' ? key.label : null,
		...parseOpenRouterKey(key, credits),
	};
}

// ============================================================================
// Ollama Cloud
// ============================================================================

export function usd(amount: number): string {
	return `$${amount.toFixed(2)}`;
}

/**
 * Ollama's `/api/balance` (docs.ollama.com/api/balance): current plans report
 * an included credit for the billing period plus purchased credit; legacy
 * plans report session and weekly windows instead. `/api/usage` adds the
 * requests and spend of the last 7 days.
 */
export function parseOllama(balance: Record<string, unknown> | null, usage: Record<string, unknown> | null): { windows: QuotaWindow[]; balances: QuotaBalance[]; stats: QuotaStat[]; warning: string | null } {
	const windows: QuotaWindow[] = [];
	const balances: QuotaBalance[] = [];
	const stats: QuotaStat[] = [];

	const included = (balance?.included ?? null) as Record<string, unknown> | null;
	for (const [key, label, seconds] of [['session', 'Session (5h)', 5 * HOUR], ['weekly', 'Weekly', 7 * DAY]] as const) {
		const block = included?.[key] as { remaining_percent?: unknown; resets_at?: unknown } | undefined;
		const remaining = num(block?.remaining_percent);
		if (remaining !== null) windows.push(percentWindow(key, label, 100 - remaining, toIso(block?.resets_at), seconds));
	}

	const allowance = num(included?.allowance_usd);
	const left = num(included?.balance_usd);
	const renewsAt = toIso((included?.period as { until?: unknown } | undefined)?.until);
	if (allowance !== null && allowance > 0 && left !== null) {
		windows.push(countWindow('included', 'Included credit', Math.max(0, allowance - left), allowance, 'usd', renewsAt, 30 * DAY));
	} else if (left !== null) {
		balances.push({ id: 'included', label: 'Included credit', amount: left, currency: 'USD', renewsAt, of: allowance });
	}
	const purchased = num((balance?.purchased as { balance_usd?: unknown } | undefined)?.balance_usd);
	if (purchased !== null) balances.push({ id: 'purchased', label: 'Purchased credit', amount: purchased, currency: 'USD' });

	const totals = (usage?.totals ?? null) as Record<string, unknown> | null;
	if (totals) {
		const requests = num(totals.request_count) ?? 0;
		const spent = num(totals.usage_usd) ?? 0;
		stats.push({ label: 'Last 7 days', value: `${requests.toLocaleString('en-US')} requests, ${usd(spent)}` });
	}

	// No window and no credit at all: Ollama refuses every cloud request until
	// credit is added or the plan's period renews (it answers 402).
	const noCredit = windows.length === 0 && (left ?? 0) <= 0 && (purchased ?? 0) <= 0 && left !== null;
	const warning = noCredit ? 'No credit left. Cloud requests are refused until credit is added or the plan renews.' : null;
	return { windows, balances, stats, warning };
}

export async function readOllama(apiKey: string): Promise<SourceResult> {
	const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
	const balance = (await request('https://ollama.com/api/balance', { headers, label: 'Ollama Cloud' })).body as Record<string, unknown> | null;
	let usage: Record<string, unknown> | null = null;
	let me: Record<string, unknown> | null = null;
	try {
		usage = (await request('https://ollama.com/api/usage', { headers, label: 'Ollama Cloud' })).body as Record<string, unknown> | null;
	} catch {
		// Windows are only reported on paid plans; the balance stands alone.
	}
	try {
		me = (await request('https://ollama.com/api/me', { method: 'POST', headers, label: 'Ollama Cloud' })).body as Record<string, unknown> | null;
	} catch {
		// Identity is a nicety.
	}
	const id = typeof me?.ID === 'string' ? me.ID : null;
	return {
		identity: id ? `ollama-cloud:${id}` : `ollama-cloud:${hashKey(apiKey)}`,
		plan: typeof me?.Plan === 'string' ? titleCase(me.Plan) : null,
		accountLabel: typeof me?.Email === 'string' ? me.Email : null,
		...parseOllama(balance, usage),
	};
}

// ============================================================================
// Balance-only providers: DeepSeek, Moonshot
// ============================================================================

export function parseDeepSeekBalance(data: Record<string, unknown>): QuotaBalance[] {
	const infos = Array.isArray(data.balance_infos) ? data.balance_infos as Array<Record<string, unknown>> : [];
	return infos
		.map(info => ({ currency: String(info.currency ?? '').toUpperCase(), total: num(info.total_balance) }))
		.filter(info => info.currency && info.total !== null)
		.map(info => ({ id: `balance_${info.currency}`, label: 'Balance', amount: info.total!, currency: info.currency }));
}

export async function readDeepSeek(apiKey: string): Promise<SourceResult> {
	const { body } = await request('https://api.deepseek.com/user/balance', { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, label: 'DeepSeek' });
	return { identity: `deepseek:${hashKey(apiKey)}`, plan: null, accountLabel: null, windows: [], balances: parseDeepSeekBalance((body ?? {}) as Record<string, unknown>) };
}

export async function readMoonshot(apiKey: string, baseUrl: string | null, provider: string): Promise<SourceResult> {
	const china = provider.endsWith('-cn') || (baseUrl ?? '').includes('moonshot.cn');
	const base = (baseUrl && /moonshot\.(ai|cn)/.test(baseUrl) ? baseUrl : (china ? 'https://api.moonshot.cn/v1' : 'https://api.moonshot.ai/v1')).replace(/\/$/, '');
	const { body } = await request(`${base}/users/me/balance`, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, label: 'Moonshot AI' });
	const data = ((body as { data?: unknown } | null)?.data ?? {}) as Record<string, unknown>;
	const available = num(data.available_balance);
	const balances: QuotaBalance[] = available === null ? [] : [{ id: 'balance', label: 'Balance', amount: available, currency: china ? 'CNY' : 'USD' }];
	return { identity: `moonshot:${hashKey(apiKey)}`, plan: null, accountLabel: null, windows: [], balances };
}

// ============================================================================
// Coding plans: Kimi, Z.ai / Zhipu, MiniMax, OpenCode Go
// ============================================================================

const KIMI_PLANS: Record<string, string> = {
	LEVEL_BASIC: 'Moderato',
	LEVEL_INTERMEDIATE: 'Allegretto',
	LEVEL_ADVANCED: 'Allegro',
	LEVEL_STANDARD: 'Vivace',
};

export function parseKimiUsage(data: Record<string, unknown>): { windows: QuotaWindow[]; plan: string | null } {
	const windows: QuotaWindow[] = [];
	const usage = (data.usage ?? {}) as Record<string, unknown>;
	const limit = num(usage.limit);
	if (limit !== null && limit > 0) {
		const remaining = num(usage.remaining);
		const used = remaining !== null ? limit - remaining : (num(usage.used) ?? 0);
		windows.push(countWindow('weekly', 'Weekly', Math.max(0, used), limit, 'requests', toIso(usage.resetTime ?? usage.reset_at ?? usage.resetAt), 7 * DAY));
	}
	if (Array.isArray(data.limits)) {
		(data.limits as Array<Record<string, unknown>>).forEach((item, index) => {
			const detail = (item.detail ?? {}) as Record<string, unknown>;
			const max = num(detail.limit);
			if (max === null || max <= 0) return;
			const remaining = num(detail.remaining) ?? max;
			const windowInfo = (item.window ?? {}) as Record<string, unknown>;
			const duration = num(windowInfo.duration);
			const unit = String(windowInfo.timeUnit ?? '');
			const seconds = duration !== null ? (/MINUTE/.test(unit) ? duration * 60 : /HOUR/.test(unit) ? duration * HOUR : /DAY/.test(unit) ? duration * DAY : null) : null;
			windows.push(countWindow(`limit_${index}`, seconds ? windowLabel(seconds) : 'Rate limit', Math.max(0, max - remaining), max, 'requests', toIso(detail.resetTime ?? detail.reset_at ?? detail.resetAt), seconds));
		});
	}
	// Newer plans report only ratios: a 5-hour and a 7-day window, and two
	// monthly buckets (all use, and coding). Kept alongside the count fields
	// above, never in place of a window they already gave.
	const usages = (data.usages ?? null) as Record<string, { used_ratio?: unknown; reset_time?: unknown }> | null;
	for (const [field, id, label, seconds] of [
		['limit_5h', 'usages_5h', 'Session (5h)', 5 * HOUR],
		['limit_7d', 'usages_7d', 'Weekly', 7 * DAY],
		['limit_month_total', 'usages_month_total', 'Monthly', 30 * DAY],
		['limit_month_code', 'usages_month_code', 'Monthly · Coding', 30 * DAY],
	] as const) {
		const ratio = num(usages?.[field]?.used_ratio);
		if (ratio === null || windows.some(w => w.label === label)) continue;
		windows.push(percentWindow(id, label, ratio * 100, toIso(usages?.[field]?.reset_time), seconds));
	}
	const level = (data.user as { membership?: { level?: unknown } } | undefined)?.membership?.level;
	return { windows, plan: typeof level === 'string' ? (KIMI_PLANS[level] ?? titleCase(level.replace(/^LEVEL_/, ''))) : null };
}

/** Kimi Code is served from two hosts: api.kimi.ai (global) and api.kimi.com (China). */
export async function readKimi(apiKey: string, global = false): Promise<SourceResult> {
	const { body } = await request(`https://api.kimi.${global ? 'ai' : 'com'}/coding/v1/usages`, {
		headers: { Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey, Accept: 'application/json' },
		label: 'Kimi',
	});
	const { windows, plan } = parseKimiUsage((body ?? {}) as Record<string, unknown>);
	return { identity: `kimi-coding:${hashKey(apiKey)}`, plan, accountLabel: null, windows, balances: [] };
}

export function parseZaiQuota(json: Record<string, unknown>): { windows: QuotaWindow[]; plan: string | null } {
	const data = (json.data ?? {}) as Record<string, unknown>;
	const windows: QuotaWindow[] = [];
	const limits = Array.isArray(data.limits) ? data.limits as Array<Record<string, unknown>> : [];
	limits.forEach((limit, index) => {
		if (limit.type !== 'TOKENS_LIMIT' && limit.type !== 'CREDIT_LIMIT') return;
		const used = num(limit.percentage);
		if (used === null) return;
		const count = num(limit.number);
		// unit 3 = hours (number = window length), unit 6 = week.
		const seconds = limit.unit === 3 && count ? count * HOUR : limit.unit === 6 ? 7 * DAY : null;
		windows.push(percentWindow(`limit_${index}`, seconds ? windowLabel(seconds) : 'Limit', used, toIso(limit.nextResetTime), seconds));
	});
	const level = typeof data.level === 'string' ? data.level : null;
	return { windows, plan: level ? titleCase(level.toLowerCase()) : null };
}

export async function readZai(apiKey: string, china: boolean): Promise<SourceResult> {
	const url = china ? 'https://open.bigmodel.cn/api/monitor/usage/quota/limit' : 'https://api.z.ai/api/monitor/usage/quota/limit';
	const label = china ? 'Zhipu AI' : 'Z.ai';
	const { body } = await request(url, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, label });
	const json = (body ?? {}) as Record<string, unknown>;
	// Errors come back as 200 with `success: false` (verified with a bad key).
	if (json.success === false) {
		const message = typeof json.msg === 'string' ? json.msg : 'The plan could not be read.';
		if (num(json.code) === 401) throw new NeedsReauthError(`${label} rejected the API key. ${message}`);
		if (/coding\s*plan/i.test(message)) throw new Error(`This ${label} key has no Coding Plan.`);
		throw new Error(message);
	}
	const { windows, plan } = parseZaiQuota(json);
	return { identity: `${china ? 'zhipu' : 'zai'}:${hashKey(apiKey)}`, plan, accountLabel: null, windows, balances: [] };
}

const MINIMAX_URLS = {
	intl: ['https://www.minimax.io/v1/token_plan/remains', 'https://api.minimax.io/v1/api/openplatform/coding_plan/remains'],
	cn: ['https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains', 'https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains'],
};

/**
 * MiniMax reports each model bucket with a 5-hour and a weekly count. On the
 * `coding_plan/remains` endpoint the "usage" count is what is LEFT; on
 * `token_plan/remains` it is what was used. Newer buckets carry only percents.
 */
export function parseMiniMaxRemains(payload: Record<string, unknown>, countMeansRemaining: boolean, now = Date.now()): QuotaWindow[] {
	const models = (payload.model_remains ?? payload.modelRemains) as Array<Record<string, unknown>> | undefined;
	const windows: QuotaWindow[] = [];
	for (const model of Array.isArray(models) ? models : []) {
		const rawName = String(model.model_name ?? model.modelName ?? '').trim();
		const name = !rawName ? 'MiniMax' : (rawName === 'MiniMax-M*' || rawName === 'general') ? 'M-series' : titleCase(rawName);
		for (const [suffix, label, seconds, totalKey, countKey, percentKey, remainsKey, endKey] of [
			['5h', 'Session (5h)', 5 * HOUR, 'current_interval_total_count', 'current_interval_usage_count', 'current_interval_remaining_percent', 'remains_time', 'end_time'],
			['7d', 'Weekly', 7 * DAY, 'current_weekly_total_count', 'current_weekly_usage_count', 'current_weekly_remaining_percent', 'weekly_remains_time', 'weekly_end_time'],
		] as const) {
			const total = num(model[totalKey]) ?? 0;
			const remainingPercent = num(model[percentKey]);
			if (total <= 0 && remainingPercent === null) continue;
			const remainsMs = num(model[remainsKey]) ?? 0;
			const resetsAt = remainsMs > 0 ? new Date(now + remainsMs).toISOString() : toIso(model[endKey]);
			const id = `${rawName || 'minimax'}_${suffix}`;
			const fullLabel = `${name} · ${label}`;
			if (total > 0) {
				const count = Math.max(0, num(model[countKey]) ?? 0);
				const used = countMeansRemaining ? Math.max(0, total - count) : Math.min(count, total);
				const window = countWindow(id, fullLabel, used, total, 'requests', resetsAt, seconds);
				if (remainingPercent !== null) window.usedPercent = clampPercent(100 - remainingPercent);
				windows.push(window);
			} else {
				windows.push(percentWindow(id, fullLabel, 100 - remainingPercent!, resetsAt, seconds));
			}
		}
	}
	return windows;
}

export async function readMiniMax(apiKey: string, china: boolean): Promise<SourceResult> {
	const urls = china ? MINIMAX_URLS.cn : MINIMAX_URLS.intl;
	let lastError: Error | null = null;
	// One source, two hosts: MiniMax serves the same plan from either, and
	// retires them independently — a 404 on one is not an answer.
	for (const url of urls) {
		try {
			const { body } = await request(url, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, label: 'MiniMax' });
			const payload = (body ?? {}) as Record<string, unknown>;
			const base = (payload.base_resp ?? payload.baseResp ?? {}) as { status_code?: unknown; status_msg?: unknown };
			const code = num(base.status_code) ?? 0;
			if (code === 1004) throw new NeedsReauthError('MiniMax rejected the API key. Use an active Token/Coding Plan key.');
			if (code !== 0) throw new Error(String(base.status_msg ?? 'MiniMax quota API error'));
			return {
				identity: `${china ? 'minimax-cn' : 'minimax'}:${hashKey(apiKey)}`,
				plan: null,
				accountLabel: null,
				windows: parseMiniMaxRemains(payload, url.includes('/coding_plan/remains')),
				balances: [],
			};
		} catch (error) {
			if (error instanceof NeedsReauthError) throw error;
			lastError = error as Error;
		}
	}
	throw lastError ?? new Error('MiniMax usage unavailable');
}

export function parseOpenCodePlan(data: Record<string, unknown>): QuotaWindow[] {
	const usage = (data.usage ?? {}) as Record<string, Record<string, unknown>>;
	const windows: QuotaWindow[] = [];
	for (const [key, label, seconds] of [['rolling', 'Rolling', null], ['weekly', 'Weekly', 7 * DAY], ['monthly', 'Monthly', 30 * DAY]] as const) {
		const used = num(usage[key]?.percent);
		if (used === null) continue;
		windows.push(percentWindow(key, label, used, toIso(usage[key]?.resetsAt), seconds));
	}
	return windows;
}

/** OpenCode Go's plan windows. (OpenCode Zen, pay as you go, has no usage endpoint: its old one answers 404.) */
export async function readOpenCodeGo(apiKey: string): Promise<SourceResult> {
	const { body } = await request('https://opencode.ai/inference/go/v1/usage', { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, label: 'OpenCode Go' });
	return {
		identity: `opencode-go:${hashKey(apiKey)}`,
		plan: 'OpenCode Go',
		accountLabel: null,
		windows: parseOpenCodePlan((body ?? {}) as Record<string, unknown>),
		balances: [],
	};
}

// ============================================================================
// Cloudflare Workers AI
// ============================================================================

/** Workers AI includes this many neurons a day on every plan, reset at 00:00 UTC. */
const CLOUDFLARE_FREE_NEURONS = 10_000;

export async function readCloudflare(cred: Extract<QuotaCredential, { kind: 'api_key' }>): Promise<SourceResult> {
	const accountId = cred.env.CLOUDFLARE_ACCOUNT_ID
		?? /\/accounts\/([0-9a-f]{32})\//i.exec(cred.baseUrl ?? '')?.[1];
	if (!accountId) throw new NeedsReauthError('Add the Cloudflare account ID to this account to see Workers AI usage.');
	const today = new Date().toISOString().slice(0, 10);
	const query = `{ viewer { accounts(filter: { accountTag: "${accountId}" }) { aiInferenceAdaptiveGroups(limit: 1, filter: { date_geq: "${today}" }) { sum { totalNeurons } } } } }`;
	const { body } = await request('https://api.cloudflare.com/client/v4/graphql', {
		// A bad token is answered with 400 and code 9106, not 401.
		authFailure: (status, text) => status === 400 && /"code":\s*(9106|10000)|Authentication failed/i.test(text),
		method: 'POST',
		headers: { Authorization: `Bearer ${cred.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
		body: JSON.stringify({ query }),
		label: 'Cloudflare',
	});
	const data = (body ?? {}) as { data?: { viewer?: { accounts?: Array<{ aiInferenceAdaptiveGroups?: Array<{ sum?: { totalNeurons?: unknown } }> }> } } | null; errors?: Array<{ message?: string; extensions?: { code?: string } }> };
	const error = data.errors?.[0];
	if (error) {
		if (error.extensions?.code === 'authz' || /not authorized/i.test(error.message ?? '')) {
			throw new NeedsReauthError('This API token can\'t read Workers AI usage. Give it the "Account Analytics: Read" permission to see it.');
		}
		throw new Error(`Cloudflare usage request failed. ${error.message ?? ''}`.trim());
	}
	const groups = data.data?.viewer?.accounts?.[0]?.aiInferenceAdaptiveGroups ?? [];
	const used = groups.reduce((sum, g) => sum + (num(g.sum?.totalNeurons) ?? 0), 0);
	const window = countWindow('free_neurons', 'Free neurons · Daily', Math.round(used), CLOUDFLARE_FREE_NEURONS, 'credits', nextUtcMidnight(), DAY);
	window.unit = 'credits';
	return { identity: `cloudflare:${accountId}`, plan: null, accountLabel: null, windows: [window], balances: [] };
}

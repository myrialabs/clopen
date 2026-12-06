/**
 * Usage & quota — shared between the backend ledger/quota service and the UI.
 *
 * Two independent things live here:
 *
 *   - Spend: what each turn consumed (tokens, requests, USD). Recorded locally
 *     for every engine and every provider, so it works even where the provider
 *     has nothing to ask.
 *   - Quota: what the provider says is left (5-hour session, weekly, monthly,
 *     balance…). Read from the provider itself, one fixed source per kind of
 *     credential, never guessed.
 */

import type { EngineType } from './unified';

// ============================================================================
// Spend (ledger)
// ============================================================================

/** Where a record's USD figure came from. */
export type UsageCostSource =
	/** The engine reported what the turn cost. */
	| 'engine'
	/** Tokens × the model's list price on models.dev. */
	| 'estimated'
	/** Nothing reported and the model has no known price. */
	| 'unknown';

/**
 * How the account behind a record is paid for. A subscription's USD figure is
 * what the same tokens would cost on the API ("API-equivalent"), not a charge.
 */
export type UsageBillingKind = 'api' | 'subscription';

/** Tokens and cost for one model within one turn. */
export interface UsageEntry {
	model: string;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** Reasoning tokens, already counted inside outputTokens. */
	reasoningTokens: number;
	/** Model API calls behind the entry (Copilot: premium requests). */
	requests: number;
	/** USD the engine reported, or null when it reports none. */
	costUsd: number | null;
}

/** One stored ledger row. */
export interface UsageRecord extends UsageEntry {
	id: number;
	createdAt: string;
	engine: EngineType;
	/** Provider the engine routed through (anthropic, openrouter, ollama-cloud…). */
	provider: string;
	accountId: number | null;
	accountName: string | null;
	projectId: string | null;
	chatSessionId: string | null;
	costSource: UsageCostSource;
	billingKind: UsageBillingKind;
	/** 'live' = recorded as the turn finished; 'backfill' = rebuilt from saved messages. */
	origin: 'live' | 'backfill';
}

export type UsageGroupBy = 'engine' | 'provider' | 'model' | 'account' | 'project' | 'session' | 'day';

export interface UsageTotals {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	requests: number;
	turns: number;
	costUsd: number;
	/** Part of costUsd that is an estimate rather than engine-reported. */
	estimatedCostUsd: number;
	/** Part of costUsd billed to a subscription (API-equivalent, not charged). */
	subscriptionCostUsd: number;
	/** Turns whose cost could not be priced at all. */
	unpricedTurns: number;
}

export interface UsageGroupRow extends UsageTotals {
	key: string;
	label: string;
	/** Secondary text (e.g. engine of an account, project of a session). */
	detail?: string | null;
}

export interface UsageFilter {
	/** Inclusive ISO start. */
	from: string;
	/** Exclusive ISO end. */
	to: string;
	engine?: EngineType | null;
	provider?: string | null;
	accountId?: number | null;
	projectId?: string | null;
	chatSessionId?: string | null;
}

export interface UsageSummary {
	totals: UsageTotals;
	/** Day buckets in the viewer's time zone, oldest first. */
	daily: Array<{ day: string; costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }>;
	backfill: UsageBackfillStatus;
}

export interface UsageBackfillStatus {
	state: 'pending' | 'running' | 'done';
	processedSessions: number;
	totalSessions: number;
}

// ============================================================================
// Budgets
// ============================================================================

export type UsageBudgetScope = 'global' | 'engine' | 'provider' | 'account';
export type UsageBudgetPeriod = 'daily' | 'weekly' | 'monthly';

export interface UsageBudget {
	id: number;
	scope: UsageBudgetScope;
	/** Engine type, provider id or account id (as text); null for global. */
	scopeValue: string | null;
	period: UsageBudgetPeriod;
	limitUsd: number;
	createdAt: string;
}

export interface UsageBudgetStatus extends UsageBudget {
	label: string;
	spentUsd: number;
	usedPercent: number;
	periodStart: string;
	resetsAt: string;
}

// ============================================================================
// Quota
// ============================================================================

/**
 * The service a quota is read from. One per kind of credential — the same
 * ChatGPT sign-in used by Codex, Pi and Cline is ONE source and shows once.
 */
export type QuotaSourceId =
	/** The provider has no quota API: budgets are the only "remaining". */
	| 'none'
	/**
	 * A reader id from backend/usage/quota/registry.ts: one per provider
	 * service (claude, chatgpt, openrouter, ollama-cloud, …), and per family
	 * for providers sharing a protocol (`orc:<id>`, `billing:<id>`, `balance:<id>`).
	 */
	| (string & {});

export type QuotaUnit = 'percent' | 'requests' | 'tokens' | 'usd' | 'credits';

/** One limit window: a 5-hour session, a week, a month, a daily request cap… */
export interface QuotaWindow {
	/** Stable key within the snapshot (five_hour, seven_day, premium, …). */
	id: string;
	/** Display label, e.g. "Session (5h)", "Weekly · Opus", "Premium requests". */
	label: string;
	/** Window length in seconds when the provider says (18000 = 5 hours). */
	windowSeconds: number | null;
	/** 0–100. Null when only absolute numbers are known. */
	usedPercent: number | null;
	used: number | null;
	limit: number | null;
	unit: QuotaUnit;
	/** ISO time the window resets, when known. */
	resetsAt: string | null;
	/** The provider is refusing requests in this window right now. */
	exhausted?: boolean;
	/** Unlimited entitlement (shown as such, never as 0%). */
	unlimited?: boolean;
}

/** A prepaid or granted balance (OpenRouter credits, DeepSeek top-up…). */
export interface QuotaBalance {
	id: string;
	label: string;
	amount: number;
	currency: string;
	/** When the balance is topped up again (an included monthly credit), if it is. */
	renewsAt?: string | null;
	/** What the balance is out of, when the provider says (an allowance). */
	of?: number | null;
}

/** Something the provider reports about recent use (requests and spend in the last 7 days…). */
export interface QuotaStat {
	label: string;
	value: string;
}

export type QuotaStatus =
	/** Read just now (or cached within its freshness window). */
	| 'ok'
	/** The credential cannot read quota; signing in again fixes it. */
	| 'needs_reauth'
	/** The provider has no quota API. */
	| 'unsupported'
	/** The read failed for another reason (network, provider error). */
	| 'error';

export interface QuotaSnapshot {
	/** Dedupe key: same remote account → same key, whichever engine holds it. */
	identityKey: string;
	source: QuotaSourceId;
	sourceLabel: string;
	plan: string | null;
	/** Who the provider says this is (email / login), when it says. */
	accountLabel: string | null;
	windows: QuotaWindow[];
	balances: QuotaBalance[];
	/** Recent use as the provider reports it. */
	stats?: QuotaStat[];
	/** Read fine, but the provider is refusing requests (no credit left…). */
	warning?: string | null;
	status: QuotaStatus;
	message: string | null;
	fetchedAt: string;
}

/** An engine account and the quota behind it. */
export interface AccountQuota {
	engine: EngineType;
	accountId: number;
	accountName: string;
	isActive: boolean;
	/** Provider the account signs into (anthropic, openai-codex, openrouter…). */
	provider: string;
	providerLabel: string;
	billingKind: UsageBillingKind;
	/** How the account signs in: fixing a rejected credential means signing in again (oauth, setup-token) or replacing a key. */
	auth: 'api_key' | 'oauth' | 'setup-token';
	identityKey: string;
	snapshot: QuotaSnapshot | null;
	/** Budgets that apply to this account, shown as windows next to the provider's. */
	budgets: UsageBudgetStatus[];
}

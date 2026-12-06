/**
 * Model prices — turns token counts into USD when the engine reports none.
 *
 * Source: models.dev (the catalog OpenCode itself prices with). A compact copy
 * — provider → model → USD per million tokens — is kept in the settings table
 * so pricing works offline and right after a restart, and is refreshed once a
 * day in the background.
 *
 * Lookup goes from most to least specific:
 *   1. the provider the turn ran through, exact model id;
 *   2. the same model id under its maker (anthropic, openai, google…), which
 *      prices models reached through a router or a subscription — Copilot,
 *      ChatGPT sign-in, Cline's own router — at their API list price.
 * A subscription's figure is therefore "what these tokens would cost on the
 * API", and is labelled that way in the UI.
 */

import { settingsQueries } from '$backend/database/queries';
import { fetchModelsDevCatalog, type ModelsDevCatalog, type ModelsDevCost } from '$backend/utils/models-dev';
import type { UsageBillingKind, UsageCostSource, UsageEntry } from '$shared/types/usage';
import { debug } from '$shared/utils/logger';

const CACHE_KEY = 'usage.model_prices';
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

/** USD per million tokens. `cr`/`cw` fall back to the input price when absent. */
export interface ModelPrice {
	i: number;
	o: number;
	cr: number | null;
	cw: number | null;
	/** Prompt-size tiers, ascending: above `size` prompt tokens these prices apply. */
	tiers?: Array<{ size: number; i: number; o: number; cr: number | null; cw: number | null }>;
	/** Release date (YYYY-MM-DD), used to resolve family aliases like "opus". */
	d?: string;
}

export interface PriceTable {
	fetchedAt: string;
	providers: Record<string, Record<string, ModelPrice>>;
}

/** Makers whose own listing prices a model wherever it is served from, in preference order. */
const MAKER_PROVIDERS = ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'mistral', 'moonshotai', 'zai', 'minimax', 'alibaba', 'meta', 'cohere'];

/**
 * Clopen provider ids that differ from models.dev's. Anything not listed is
 * assumed to already be a models.dev id (OpenCode's providers are).
 */
const PROVIDER_ALIASES: Record<string, string> = {
	'openai-codex': 'openai',
	'openai-chatgpt': 'openai',
	github: 'github-copilot',
	copilot: 'github-copilot',
	'claude-code': 'anthropic',
	'dashscope-intl': 'alibaba',
	'dashscope-cn': 'alibaba-cn',
	fireworks: 'fireworks-ai',
	'google-gemini-cli': 'google',
	'google-antigravity': 'google',
	'kimi-coding': 'moonshotai',
	'ollama-cloud': 'ollama-cloud',
};

/** Bare family names Claude Code accepts as a model id. */
const CLAUDE_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];

let table: PriceTable | null = null;
let refreshing: Promise<void> | null = null;

// ============================================================================
// Cache
// ============================================================================

function toPrice(cost: ModelsDevCost | undefined, releaseDate?: string): ModelPrice | null {
	if (!cost || typeof cost.input !== 'number' || typeof cost.output !== 'number') return null;
	const price: ModelPrice = {
		i: cost.input,
		o: cost.output,
		cr: typeof cost.cache_read === 'number' ? cost.cache_read : null,
		cw: typeof cost.cache_write === 'number' ? cost.cache_write : null,
	};
	const tiers = (cost.tiers ?? [])
		.filter(t => typeof t.tier?.size === 'number' && typeof t.input === 'number' && typeof t.output === 'number')
		.map(t => ({
			size: t.tier!.size!,
			i: t.input!,
			o: t.output!,
			cr: typeof t.cache_read === 'number' ? t.cache_read : null,
			cw: typeof t.cache_write === 'number' ? t.cache_write : null,
		}))
		.sort((a, b) => a.size - b.size);
	if (tiers.length) price.tiers = tiers;
	if (releaseDate) price.d = releaseDate;
	return price;
}

/** Build the compact price table from a full models.dev catalog. */
export function buildPriceTable(catalog: ModelsDevCatalog, fetchedAt = new Date().toISOString()): PriceTable {
	const providers: PriceTable['providers'] = {};
	for (const [providerKey, provider] of Object.entries(catalog)) {
		const models: Record<string, ModelPrice> = {};
		for (const [modelKey, model] of Object.entries(provider.models ?? {})) {
			const price = toPrice(model.cost, model.release_date);
			if (price) models[model.id || modelKey] = price;
		}
		if (Object.keys(models).length) providers[provider.id || providerKey] = models;
	}
	return { fetchedAt, providers };
}

/** Store prices from a catalog someone already fetched (OpenCode's picker does). */
export function cacheModelPrices(catalog: ModelsDevCatalog): void {
	try {
		table = buildPriceTable(catalog);
		normalizedIndex = null;
		settingsQueries.set(CACHE_KEY, JSON.stringify(table));
	} catch (error) {
		debug.warn('usage', 'Could not cache model prices:', error);
	}
}

function loadTable(): PriceTable | null {
	if (table) return table;
	try {
		const raw = settingsQueries.get(CACHE_KEY)?.value;
		if (raw) table = JSON.parse(raw) as PriceTable;
	} catch {
		table = null;
	}
	return table;
}

/**
 * Fetch prices when there are none or they are a day old. Never throws: a
 * failed refresh keeps whatever is cached, and a turn without a price is
 * recorded as such and priced again by nobody — the ledger never blocks on it.
 */
export function refreshModelPricesIfStale(): Promise<void> {
	const current = loadTable();
	if (current && Date.now() - Date.parse(current.fetchedAt) < REFRESH_AFTER_MS) return Promise.resolve();
	if (refreshing) return refreshing;
	refreshing = fetchModelsDevCatalog()
		.then(catalog => cacheModelPrices(catalog))
		.catch(error => debug.warn('usage', 'Model price refresh failed (keeping cached prices):', error))
		.finally(() => { refreshing = null; });
	return refreshing;
}

/** Tests only: price against a fixed table instead of the cached one. */
export function setPriceTableForTesting(next: PriceTable | null): void {
	table = next;
	normalizedIndex = null;
}

// ============================================================================
// Lookup
// ============================================================================

/** Lowercase, dots → dashes, no date suffix — "claude-haiku-4.5-20251001" → "claude-haiku-4-5". */
export function normalizeModelId(model: string): string {
	return model
		.trim()
		.toLowerCase()
		.replace(/\s+/g, '-')
		.replace(/\./g, '-')
		.replace(/-(20\d{6}|\d{4}-\d{2}-\d{2})$/, '')
		.replace(/-latest$/, '');
}

/** "anthropic/claude-sonnet-4.5" → "claude-sonnet-4.5"; ":free" and similar routing suffixes dropped. */
function bareModelId(model: string): string {
	const last = model.split('/').pop() ?? model;
	return last.replace(/:[a-z0-9-]+$/i, '');
}

let normalizedIndex: Map<string, Array<{ provider: string; price: ModelPrice }>> | null = null;

function getNormalizedIndex(current: PriceTable): Map<string, Array<{ provider: string; price: ModelPrice }>> {
	if (normalizedIndex) return normalizedIndex;
	const index = new Map<string, Array<{ provider: string; price: ModelPrice }>>();
	for (const [provider, models] of Object.entries(current.providers)) {
		for (const [model, price] of Object.entries(models)) {
			const key = normalizeModelId(bareModelId(model));
			const list = index.get(key) ?? [];
			list.push({ provider, price });
			index.set(key, list);
		}
	}
	normalizedIndex = index;
	return index;
}

function makerRank(provider: string): number {
	const rank = MAKER_PROVIDERS.indexOf(provider);
	return rank === -1 ? MAKER_PROVIDERS.length : rank;
}

/** The newest Claude model of a family ("opus" → the latest claude-opus-*). */
function resolveClaudeFamily(family: string, current: PriceTable): string | null {
	const models = current.providers.anthropic ?? {};
	let best: { id: string; date: string } | null = null;
	for (const [id, price] of Object.entries(models)) {
		if (!id.startsWith(`claude-${family}-`)) continue;
		const date = price.d ?? '';
		if (!best || date > best.date) best = { id, date };
	}
	return best?.id ?? null;
}

/**
 * Find the price for a model served by `provider`. Returns null when neither
 * the provider nor the model's maker lists it.
 */
export function findModelPrice(provider: string, model: string): ModelPrice | null {
	const current = loadTable();
	if (!current || !model) return null;

	let modelId = model.trim();
	const lower = modelId.toLowerCase();
	if (CLAUDE_FAMILIES.includes(lower)) modelId = resolveClaudeFamily(lower, current) ?? modelId;

	const providerId = PROVIDER_ALIASES[provider] ?? provider;
	const exact = current.providers[providerId]?.[modelId];
	if (exact) return exact;

	const key = normalizeModelId(bareModelId(modelId));
	const candidates = getNormalizedIndex(current).get(key);
	if (!candidates?.length) return null;

	const sameProvider = candidates.find(c => c.provider === providerId);
	if (sameProvider) return sameProvider.price;

	return [...candidates].sort((a, b) => makerRank(a.provider) - makerRank(b.provider))[0]!.price;
}

/** Same model, but from its maker — for a provider that lists it at 0 (a reseller's bundled price). */
function findMakerPrice(model: string): ModelPrice | null {
	const current = loadTable();
	if (!current) return null;
	const key = normalizeModelId(bareModelId(model));
	const makers = (getNormalizedIndex(current).get(key) ?? [])
		.filter(c => MAKER_PROVIDERS.includes(c.provider))
		.sort((a, b) => makerRank(a.provider) - makerRank(b.provider));
	return makers[0]?.price ?? null;
}

function isFree(price: ModelPrice): boolean {
	return price.i === 0 && price.o === 0;
}

/**
 * USD for an entry at a price, applying the prompt-size tier its average call
 * reached. Without a call count the average is unknowable, so the base rate
 * applies.
 */
export function costAtPrice(entry: UsageEntry, price: ModelPrice): number {
	let rate: { i: number; o: number; cr: number | null; cw: number | null } = price;
	if (entry.requests > 0) {
		const promptPerCall = (entry.inputTokens + entry.cacheReadTokens + entry.cacheWriteTokens) / entry.requests;
		for (const tier of price.tiers ?? []) {
			if (promptPerCall > tier.size) rate = tier;
		}
	}
	const usd = (
		entry.inputTokens * rate.i +
		entry.outputTokens * rate.o +
		entry.cacheReadTokens * (rate.cr ?? rate.i) +
		entry.cacheWriteTokens * (rate.cw ?? rate.i)
	) / 1_000_000;
	return Math.round(usd * 1e8) / 1e8;
}

/**
 * Settle an entry's USD and say where it came from.
 *
 * A positive engine figure wins. Otherwise the turn is priced from the list:
 * on a subscription a provider's 0 is its bundled price, not the model's, so
 * the maker's price is used to show what the tokens are worth.
 */
export function settleCost(
	entry: UsageEntry,
	provider: string,
	billingKind: UsageBillingKind
): { costUsd: number | null; costSource: UsageCostSource } {
	if (entry.costUsd !== null && entry.costUsd > 0) {
		return { costUsd: entry.costUsd, costSource: 'engine' };
	}

	let price = findModelPrice(provider, entry.model);
	if (price && isFree(price) && billingKind === 'subscription') {
		price = findMakerPrice(entry.model) ?? price;
	}
	if (price) return { costUsd: costAtPrice(entry, price), costSource: 'estimated' };

	// The engine said 0 for a model nobody lists — a free or local model.
	if (entry.costUsd === 0) return { costUsd: 0, costSource: 'engine' };
	return { costUsd: null, costSource: 'unknown' };
}

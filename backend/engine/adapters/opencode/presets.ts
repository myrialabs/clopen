/**
 * OpenCode Provider Catalog (models.dev)
 *
 * Multi-provider preset metadata for OpenCode — fetched from
 * `models.dev/api.json` and cached in the settings table. Drives the
 * "Add Provider" picker in Settings → Agents → OpenCode.
 *
 * This file mirrors `qwen/presets.ts` (the canonical name for multi-provider
 * preset catalogs — see README §4.5). The runtime config builder that turns
 * DB-stored providers into the host's `opencode.json` lives in
 * `./config.ts`.
 */
import { settingsQueries } from '../../../database/queries';
import { fetchModelsDevCatalog } from '$backend/utils/models-dev';
import { cacheModelPrices } from '$backend/usage/pricing';
import { debug } from '$shared/utils/logger';

const CACHE_KEY = 'opencode.models_dev_cache';
const CACHE_TS_KEY = 'opencode.models_dev_cached_at';

/** Minimal provider info from models.dev — only what we need for the picker */
export interface ModelsDevProvider {
	id: string;
	name: string;
	npm: string;
	env: string[];
	api: string | null;
}

/**
 * OpenAI-compatible providers that models.dev doesn't list. They ride the same
 * path as catalog providers with an `api` URL: stored with `api_url`, the
 * account key becomes the bearer, and models are discovered from `/models`.
 * A models.dev entry with the same id wins, so these retire themselves once
 * upstream adds them.
 */
const CURATED_PROVIDERS: ModelsDevProvider[] = [
	{
		id: 'vikey',
		name: 'Vikey',
		npm: '@ai-sdk/openai-compatible',
		env: ['VIKEY_API_KEY'],
		api: 'https://api.vikey.ai/v1',
	},
	// Vikey's monthly plan: its own endpoint, which pay-as-you-go does not
	// share. Its main model is spelled out in ./endpoint.ts.
	{
		id: 'vikey-token-plan',
		name: 'Vikey Token Plan',
		npm: '@ai-sdk/openai-compatible',
		env: ['VIKEY_API_KEY'],
		api: 'https://api-plan.vikey.ai/v1',
	},
];

/** Merge curated providers into a models.dev catalog, keeping it name-sorted. */
export function withCuratedProviders(catalog: ModelsDevProvider[]): ModelsDevProvider[] {
	const ids = new Set(catalog.map(c => c.id));
	const extras = CURATED_PROVIDERS.filter(c => !ids.has(c.id));
	if (extras.length === 0) return catalog;
	return [...catalog, ...extras].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Fetch models.dev/api.json and cache a minimal provider catalog in the DB.
 * Returns the parsed catalog.
 */
export async function fetchAndCacheModelsDevCatalog(): Promise<ModelsDevProvider[]> {
	const raw = await fetchModelsDevCatalog();
	// The same response carries every model's price; keep the ledger's copy
	// current while we have it rather than fetching it a second time.
	cacheModelPrices(raw);

	const catalog: ModelsDevProvider[] = [];
	for (const [key, entry] of Object.entries(raw)) {
		if (!entry.npm) continue;
		catalog.push({
			id: entry.id || key,
			name: entry.name || key,
			npm: entry.npm,
			env: entry.env || [],
			api: entry.api || null,
		});
	}

	catalog.sort((a, b) => a.name.localeCompare(b.name));

	settingsQueries.set(CACHE_KEY, JSON.stringify(catalog));
	settingsQueries.set(CACHE_TS_KEY, new Date().toISOString());

	debug.log('engine', `Cached ${catalog.length} providers from models.dev`);
	return withCuratedProviders(catalog);
}

/**
 * Get the cached models.dev catalog from DB. Returns null if not cached.
 */
export function getCachedModelsDevCatalog(): { catalog: ModelsDevProvider[]; cachedAt: string } | null {
	const cached = settingsQueries.get(CACHE_KEY);
	const cachedAt = settingsQueries.get(CACHE_TS_KEY);

	if (!cached?.value || !cachedAt?.value) return null;

	try {
		return {
			catalog: withCuratedProviders(JSON.parse(cached.value) as ModelsDevProvider[]),
			cachedAt: cachedAt.value,
		};
	} catch {
		return null;
	}
}

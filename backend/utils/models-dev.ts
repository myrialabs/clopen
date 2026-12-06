/**
 * models.dev catalog — the one place Clopen fetches it.
 *
 * Two readers share it: OpenCode's "Add Provider" picker (provider metadata)
 * and the usage ledger (per-model list prices). Fetching it in one place means
 * one request, one timeout, one shape to keep up with.
 */

import { debug } from '$shared/utils/logger';

const MODELS_DEV_URL = 'https://models.dev/api.json';
const FETCH_TIMEOUT_MS = 30_000;

/** USD per million tokens, as models.dev publishes it. */
export interface ModelsDevCost {
	input?: number;
	output?: number;
	cache_read?: number;
	cache_write?: number;
	reasoning?: number;
	/** Higher prices once the prompt passes `tier.size` tokens. */
	tiers?: Array<{
		input?: number;
		output?: number;
		cache_read?: number;
		cache_write?: number;
		tier?: { type?: string; size?: number };
	}>;
}

export interface ModelsDevModel {
	id?: string;
	name?: string;
	release_date?: string;
	cost?: ModelsDevCost;
}

export interface ModelsDevProviderEntry {
	id?: string;
	name?: string;
	npm?: string;
	env?: string[];
	api?: string;
	models?: Record<string, ModelsDevModel>;
}

export type ModelsDevCatalog = Record<string, ModelsDevProviderEntry>;

/** Fetch the full models.dev catalog. Throws on network or HTTP failure. */
export async function fetchModelsDevCatalog(): Promise<ModelsDevCatalog> {
	debug.log('engine', 'Fetching models.dev catalog...');
	const response = await fetch(MODELS_DEV_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	if (!response.ok) {
		throw new Error(`Failed to fetch models.dev: ${response.status} ${response.statusText}`);
	}
	return await response.json() as ModelsDevCatalog;
}

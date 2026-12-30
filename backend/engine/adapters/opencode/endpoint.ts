/**
 * OpenAI-compatible endpoints: who they are, how to sign in, what they offer.
 *
 * Shared by the config builder (./config.ts) and the "Fetch models" button in
 * Settings, so both read the same list from the same address.
 */

/** A model an endpoint offers. `context` is absent when the endpoint does not say. */
export interface EndpointModel {
	id: string;
	name?: string;
	context?: number;
}

/**
 * Models an endpoint serves whether or not its `/models` lists them, by
 * endpoint address. Vikey documents `/models` on the Token Plan endpoint only
 * as the list of bonus models, and gives no limit for `vikey/plan`: 200000 is
 * the figure its own Claude Code setup uses.
 */
const KNOWN_MODELS: Record<string, EndpointModel[]> = {
	'https://api-plan.vikey.ai/v1': [{ id: 'vikey/plan', name: 'Vikey Plan', context: 200_000 }]
};

function trimUrl(url: string): string {
	return url.trim().replace(/\/+$/, '');
}

export function knownModels(baseURL: string): EndpointModel[] {
	return KNOWN_MODELS[trimUrl(baseURL)] ?? [];
}

/**
 * Parse an account credential into a per-env-var map.
 *
 * Accounts created with multi-env-var providers (e.g. AWS Bedrock,
 * Cloudflare) store all secrets as a JSON object in `credential`:
 *   `{"AWS_ACCESS_KEY_ID": "...", "AWS_SECRET_ACCESS_KEY": "..."}`.
 *
 * Older single-env-var accounts store the raw secret string. Returns null
 * when the credential is not a JSON object so callers can fall back to the
 * legacy single-key behavior.
 */
export function parseCredentialMap(credential: string): Record<string, string> | null {
	const trimmed = credential.trim();
	if (!trimmed.startsWith('{')) return null;
	try {
		const parsed = JSON.parse(trimmed);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			const out: Record<string, string> = {};
			for (const [k, v] of Object.entries(parsed)) {
				if (typeof v === 'string') out[k] = v;
			}
			return out;
		}
	} catch {
		return null;
	}
	return null;
}

/**
 * The address and key to call an endpoint with.
 *
 * The account fills `${VAR}` placeholders in the base URL. Multi-secret
 * providers (e.g. Cloudflare Workers AI, whose URL embeds
 * ${CLOUDFLARE_ACCOUNT_ID} and whose bearer is CLOUDFLARE_API_KEY) store every
 * secret as a JSON bundle; single-key providers store a raw string.
 */
export function resolveEndpoint(apiUrl: string, credential?: string | null): { baseURL: string; apiKey?: string } {
	if (!credential) return { baseURL: apiUrl };
	const credentials = parseCredentialMap(credential);
	if (!credentials) return { baseURL: apiUrl, apiKey: credential };
	const keys = Object.keys(credentials);
	const tokenKey = keys.find(k => /API[_-]?(?:KEY|TOKEN)$/i.test(k)) ?? keys.find(k => /(?:KEY|TOKEN)$/i.test(k));
	return {
		baseURL: apiUrl.replace(/\$\{(\w+)\}/g, (_m, name) => credentials[name] ?? ''),
		...(tokenKey && { apiKey: credentials[tokenKey] })
	};
}

/** Known models first, then what the endpoint listed; what it says about a known model wins. */
export function withKnownModels(baseURL: string, listed: EndpointModel[]): EndpointModel[] {
	const byId = new Map(knownModels(baseURL).map(m => [m.id, m]));
	for (const model of listed) {
		const known = byId.get(model.id);
		byId.set(model.id, {
			id: model.id,
			name: model.name ?? known?.name,
			context: model.context ?? known?.context
		});
	}
	return [...byId.values()];
}

/**
 * Ask an endpoint for its models. Throws with a reason fit to show the user
 * when it cannot be reached, refuses, or answers with something else.
 */
export async function fetchEndpointModels(baseURL: string, apiKey?: string, timeoutMs = 5000): Promise<EndpointModel[]> {
	let res: Response;
	try {
		res = await fetch(`${trimUrl(baseURL)}/models`, {
			headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
			signal: AbortSignal.timeout(timeoutMs)
		});
	} catch (error) {
		throw new Error(error instanceof Error && error.name === 'TimeoutError'
			? 'The server took too long to answer.'
			: 'The server could not be reached. Check the Base URL.');
	}
	if (res.status === 401 || res.status === 403) {
		throw new Error(apiKey ? 'The server did not accept the API key.' : 'The server needs an API key.');
	}
	if (res.status === 404) throw new Error('No model list at this address. Check the Base URL.');
	if (!res.ok) throw new Error(`The server answered with HTTP ${res.status}.`);

	const body = await res.json().catch(() => null) as { data?: unknown } | null;
	if (!Array.isArray(body?.data)) throw new Error('The server did not answer with a model list.');

	const models: EndpointModel[] = [];
	for (const entry of body.data as Array<Record<string, unknown> | null>) {
		if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
		// Gateways report the context under either name, or not at all.
		const context = [entry.context_window, entry.context_length].find(v => typeof v === 'number' && v > 0);
		models.push({
			id: entry.id,
			...(typeof entry.name === 'string' && entry.name && { name: entry.name }),
			...(context !== undefined && { context: context as number })
		});
	}
	return models;
}

/**
 * Grok Build credential storage.
 *
 * Grok Build authenticates with a single `CURSOR_API_KEY` (a user API key from the
 * Grok Build dashboard, or a team service-account key). Unlike the multi-provider
 * engines (Cline/Qwen), a Grok Build account is single-provider: one `engine_providers`
 * row (`slug = 'grok-build'`) owns every stored account, and the account's
 * `credential` carries just the key.
 *
 * The key is passed to `Agent.create({ apiKey })` per stream — there is no shared
 * dotfile to swap, so multi-account within Clopen is a pure DB `is_active` switch
 * (see `backend/engine/README.md` §10.13). Stored as a JSON wrapper
 * (`{ "apiKey": "…" }`) for forward-compatibility, but a raw key string is also
 * accepted.
 */

import { engineQueries, type EngineAccount } from '$backend/database/queries/engine-queries';

export interface GrokBuildCredential {
	apiKey: string;
}

/** The single `engine_providers` row that owns every Grok Build account. */
export function getGrokBuildProvider() {
	return engineQueries.getProviderBySlug('grok-build', 'grok-build');
}

/** Every stored Grok Build account. */
export function getGrokBuildAccounts(): EngineAccount[] {
	const provider = getGrokBuildProvider();
	return provider ? engineQueries.getAccountsByProvider(provider.id) : [];
}

/** The active Grok Build account (or the most recently added one as a fallback). */
export function getActiveGrokBuildAccount(): EngineAccount | null {
	const active = engineQueries.getActiveAccountForEngine('grok-build');
	if (active) return active;
	const accounts = getGrokBuildAccounts();
	return accounts.length ? accounts[accounts.length - 1] : null;
}

/** Parse a stored `engine_accounts.credential` blob into a Grok Build credential. */
export function parseGrokBuildCredential(stored: string | null | undefined): GrokBuildCredential | null {
	if (!stored) return null;
	const trimmed = stored.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith('{')) {
		try {
			const parsed = JSON.parse(trimmed) as Partial<GrokBuildCredential>;
			return parsed?.apiKey ? { apiKey: parsed.apiKey } : null;
		} catch {
			return null;
		}
	}
	// Raw API key.
	return { apiKey: trimmed };
}

export function serializeGrokBuildCredential(cred: GrokBuildCredential): string {
	return JSON.stringify(cred);
}

/** Resolve the API key for an account, throwing if it is unusable. */
export function resolveGrokBuildApiKey(account: EngineAccount): string {
	const parsed = parseGrokBuildCredential(account.credential);
	if (!parsed) throw new Error('Grok Build account has no usable API key.');
	return parsed.apiKey;
}

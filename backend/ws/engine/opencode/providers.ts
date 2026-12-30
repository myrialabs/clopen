/**
 * OpenCode Provider Management Handlers
 *
 * CRUD for providers and accounts, models.dev catalog, and server restart.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { engineQueries } from '../../../database/queries';
import {
	fetchAndCacheModelsDevCatalog,
	getCachedModelsDevCatalog,
	withCuratedProviders,
} from '../../../engine/adapters/opencode/presets';
import { fetchEndpointModels, resolveEndpoint, withKnownModels } from '../../../engine/adapters/opencode/endpoint';
import { debug } from '$shared/utils/logger';

// Shared typebox schemas
const AccountSchema = t.Object({
	id: t.Number(),
	name: t.String(),
	isActive: t.Boolean(),
	createdAt: t.String(),
});

const ProviderSchema = t.Object({
	id: t.Number(),
	slug: t.String(),
	name: t.String(),
	npm: t.Union([t.String(), t.Null()]),
	apiUrl: t.Union([t.String(), t.Null()]),
	options: t.String(),
	isEnabled: t.Boolean(),
	createdAt: t.String(),
	accounts: t.Array(AccountSchema),
});

export const openCodeProviderHandler = createRouter()

	// ═══════════════════════════════════════
	// Provider CRUD
	// ═══════════════════════════════════════

	.http('engine:opencode-providers-list', {
		data: t.Object({}),
		response: t.Object({
			providers: t.Array(ProviderSchema)
		})
	}, async () => {
		const providers = engineQueries.getProvidersWithAccounts('opencode');
		return {
			providers: providers.map(p => ({
				id: p.id,
				slug: p.slug,
				name: p.name,
				npm: p.npm,
				apiUrl: p.api_url,
				options: p.options,
				isEnabled: p.is_enabled === 1,
				createdAt: p.created_at,
				accounts: p.accounts.map(a => ({
					id: a.id,
					name: a.name,
					isActive: a.is_active === 1,
					createdAt: a.created_at,
				})),
			}))
		};
	})

	.http('engine:opencode-provider-add', {
		data: t.Object({
			slug: t.String({ minLength: 1 }),
			name: t.String({ minLength: 1 }),
			npm: t.Optional(t.Union([t.String(), t.Null()])),
			apiUrl: t.Optional(t.String()),
			options: t.Optional(t.String()),
			accountName: t.String({ minLength: 1 }),
			// Empty string allowed: custom OpenAI-compatible endpoints (e.g. a
			// local LLM) often need no API key. The frontend still requires a
			// credential for catalog providers via its own validation.
			credential: t.String(),
		}),
		response: t.Object({
			provider: ProviderSchema
		})
	}, async ({ data }) => {
		// Check if provider already exists
		const existing = engineQueries.getProviderBySlug('opencode', data.slug);
		if (existing) {
			throw new Error(`Provider "${data.slug}" already configured`);
		}

		// Create provider
		const provider = engineQueries.createProvider({
			engineType: 'opencode',
			slug: data.slug,
			name: data.name,
			npm: data.npm ?? undefined,
			apiUrl: data.apiUrl,
			options: data.options,
		});

		// Create first account (auto-active)
		const account = engineQueries.createAccount(provider.id, data.accountName, data.credential);

		debug.log('engine', `OpenCode provider added: ${data.slug} with account "${data.accountName}"`);

		return {
			provider: {
				id: provider.id,
				slug: provider.slug,
				name: provider.name,
				npm: provider.npm,
				apiUrl: provider.api_url,
				options: provider.options,
				isEnabled: provider.is_enabled === 1,
				createdAt: provider.created_at,
				accounts: [{
					id: account.id,
					name: account.name,
					isActive: account.is_active === 1,
					createdAt: account.created_at,
				}],
			}
		};
	})

	.http('engine:opencode-provider-remove', {
		data: t.Object({ id: t.Number() }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		engineQueries.deleteProvider(data.id);
		debug.log('engine', `OpenCode provider removed: ${data.id}`);
		return { success: true };
	})

	.http('engine:opencode-provider-update', {
		data: t.Object({
			id: t.Number(),
			slug: t.Optional(t.String({ minLength: 1 })),
			name: t.Optional(t.String()),
			apiUrl: t.Optional(t.String()),
			options: t.Optional(t.String()),
		}),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		if (data.options !== undefined) {
			try { JSON.parse(data.options); } catch { throw new Error('Invalid JSON for options'); }
		}
		// Changing a provider's slug rewrites its identity in the generated
		// opencode config — reject collisions so two providers can't share one.
		if (data.slug !== undefined) {
			const existing = engineQueries.getProviderBySlug('opencode', data.slug);
			if (existing && existing.id !== data.id) {
				throw new Error(`Provider "${data.slug}" already configured`);
			}
		}
		engineQueries.updateProvider(data.id, {
			slug: data.slug,
			name: data.name,
			apiUrl: data.apiUrl,
			options: data.options,
		});
		return { success: true };
	})

	.http('engine:opencode-provider-toggle', {
		data: t.Object({ id: t.Number(), enabled: t.Boolean() }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		engineQueries.toggleProvider(data.id, data.enabled);
		return { success: true };
	})

	.http('engine:opencode-provider-update-options', {
		data: t.Object({ id: t.Number(), options: t.String() }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		// Validate JSON
		try { JSON.parse(data.options); } catch { throw new Error('Invalid JSON for options'); }
		engineQueries.updateProviderOptions(data.id, data.options);
		return { success: true };
	})

	// ═══════════════════════════════════════
	// Account CRUD
	// ═══════════════════════════════════════

	.http('engine:opencode-account-add', {
		data: t.Object({
			providerDbId: t.Number(),
			name: t.String({ minLength: 1 }),
			credential: t.String({ minLength: 1 }),
		}),
		response: t.Object({
			account: AccountSchema
		})
	}, async ({ data }) => {
		const account = engineQueries.createAccount(data.providerDbId, data.name, data.credential);
		debug.log('engine', `OpenCode account added: "${data.name}" for provider ${data.providerDbId}`);
		return {
			account: {
				id: account.id,
				name: account.name,
				isActive: account.is_active === 1,
				createdAt: account.created_at,
			}
		};
	})

	.http('engine:opencode-account-switch', {
		data: t.Object({ accountId: t.Number() }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		engineQueries.switchAccount(data.accountId);
		return { success: true };
	})

	.http('engine:opencode-account-delete', {
		data: t.Object({ accountId: t.Number() }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		engineQueries.deleteAccount(data.accountId);
		return { success: true };
	})

	.http('engine:opencode-account-rename', {
		data: t.Object({ accountId: t.Number(), name: t.String({ minLength: 1 }) }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		engineQueries.renameAccount(data.accountId, data.name);
		return { success: true };
	})

	.http('engine:opencode-account-update-credential', {
		// Empty string allowed — a keyless custom endpoint may clear its key.
		data: t.Object({ accountId: t.Number(), credential: t.String() }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		engineQueries.updateAccountCredential(data.accountId, data.credential);
		return { success: true };
	})

	// ═══════════════════════════════════════
	// Models.dev Catalog
	// ═══════════════════════════════════════

	.http('engine:opencode-models-dev-list', {
		data: t.Object({}),
		response: t.Object({
			catalog: t.Array(t.Object({
				id: t.String(),
				name: t.String(),
				npm: t.String(),
				env: t.Array(t.String()),
				api: t.Union([t.String(), t.Null()]),
			})),
			cachedAt: t.Union([t.String(), t.Null()]),
		})
	}, async () => {
		const cached = getCachedModelsDevCatalog();
		if (cached) {
			return { catalog: cached.catalog, cachedAt: cached.cachedAt };
		}

		// First time: fetch and cache
		try {
			const catalog = await fetchAndCacheModelsDevCatalog();
			return { catalog, cachedAt: new Date().toISOString() };
		} catch (error) {
			debug.error('engine', 'Failed to fetch models.dev catalog:', error);
			return { catalog: withCuratedProviders([]), cachedAt: null };
		}
	})

	.http('engine:opencode-models-dev-fetch', {
		data: t.Object({}),
		response: t.Object({
			catalog: t.Array(t.Object({
				id: t.String(),
				name: t.String(),
				npm: t.String(),
				env: t.Array(t.String()),
				api: t.Union([t.String(), t.Null()]),
			})),
			cachedAt: t.String(),
		})
	}, async () => {
		const catalog = await fetchAndCacheModelsDevCatalog();
		return { catalog, cachedAt: new Date().toISOString() };
	})

	// ═══════════════════════════════════════
	// Model Discovery
	// ═══════════════════════════════════════

	// Asked from here, not the browser: the endpoint may be local to this
	// machine, and a saved key never leaves the server.
	.http('engine:opencode-provider-fetch-models', {
		data: t.Object({
			apiUrl: t.String({ minLength: 1 }),
			/** A provider not saved yet sends the key from the form. */
			apiKey: t.Optional(t.String()),
			/** A saved provider is signed in with its active account. */
			id: t.Optional(t.Number()),
		}),
		response: t.Object({
			models: t.Array(t.Object({
				id: t.String(),
				name: t.Optional(t.String()),
				context: t.Optional(t.Number()),
			}))
		})
	}, async ({ data }) => {
		let credential = data.apiKey?.trim();
		if (data.id !== undefined) {
			const provider = engineQueries.getProvidersWithAccounts('opencode').find(p => p.id === data.id);
			if (!provider) throw new Error('Provider not found');
			credential = (provider.accounts.find(a => a.is_active === 1) ?? provider.accounts[0])?.credential;
		}

		const { baseURL, apiKey } = resolveEndpoint(data.apiUrl.trim(), credential);
		const models = withKnownModels(baseURL, await fetchEndpointModels(baseURL, apiKey));
		if (models.length === 0) throw new Error('The server lists no models.');
		return { models };
	});

/**
 * Open Code host configuration.
 *
 * Open Code 2 runs as ONE in-process host (see ./host.ts) that reads its config
 * from `opencode.json` in its config dir and reloads it the moment the file
 * changes — providers, MCP servers and agents included, no restart. This module
 * builds that file's content from Clopen's database, so the database stays the
 * single source of truth and the file is only ever a projection of it.
 *
 * What one shared host cannot hold per Profile (which connectors and subagents
 * a chat may use) is not narrowed here: the file carries the union, and each
 * session is narrowed by permission rules (see `sessionPermissions` in
 * ./stream.ts).
 *
 * The models.dev provider catalog behind the "Add Provider" picker lives in
 * `./presets.ts` — see README §4.5 for the file-naming standard.
 */

import { engineQueries } from '../../../database/queries';
import { getCachedModelsDevCatalog } from './presets';
import { getOpenCodeMcpConfig, getEnabledServerNames, getEnabledToolsForServer } from '../../../mcp';
import type { OpenCodeMcpServerConfig } from '../../../mcp/shared/opencode-config';
import { buildOpenCodeAgentCatalog, type OpenCodeInlineAgent } from '$backend/subagents';
import { getEngineConfigRevision } from '$backend/engine/config-revision';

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
 * Provider settings for the env vars models.dev names, for the providers whose
 * secrets are more than one key.
 *
 * Open Code 1 ran as a child process and was handed these as environment
 * variables. Open Code 2 runs inside Clopen, where setting them would hand every
 * provider key to every other engine and terminal Clopen starts — so each one is
 * written as the provider setting it stands for instead. Names not listed here
 * fall back by suffix in {@link settingForEnv}.
 */
const SETTING_FOR_ENV: Record<string, string> = {
	AWS_ACCESS_KEY_ID: 'accessKeyId',
	AWS_SECRET_ACCESS_KEY: 'secretAccessKey',
	AWS_SESSION_TOKEN: 'sessionToken',
	AWS_REGION: 'region',
	AWS_PROFILE: 'profile',
	AWS_BEARER_TOKEN_BEDROCK: 'apiKey',
	AZURE_RESOURCE_NAME: 'resourceName',
	AZURE_COGNITIVE_SERVICES_RESOURCE_NAME: 'resourceName',
	GOOGLE_VERTEX_PROJECT: 'project',
	GOOGLE_CLOUD_PROJECT: 'project',
	GOOGLE_VERTEX_LOCATION: 'location',
	GOOGLE_CLOUD_LOCATION: 'location',
	CLOUDFLARE_ACCOUNT_ID: 'accountId',
	CLOUDFLARE_GATEWAY_ID: 'gatewayId'
};

function settingForEnv(envName: string): string | null {
	if (SETTING_FOR_ENV[envName]) return SETTING_FOR_ENV[envName];
	if (/(?:API[_-]?KEY|TOKEN|KEY)$/i.test(envName)) return 'apiKey';
	if (/BASE[_-]?URL$/i.test(envName)) return 'baseURL';
	return null;
}

/**
 * Catalog providers (models.dev) with an active account, as V1-shape `provider`
 * entries whose `options` carry the credentials. Open Code 2 reads the V1 shape
 * and maps `options` to its provider `settings`.
 */
function buildCatalogProviders(): { enabled: string[]; providers: Record<string, unknown> } {
	const enabled: string[] = ['opencode'];
	const providers: Record<string, unknown> = {};
	const catalog = getCachedModelsDevCatalog()?.catalog ?? [];

	for (const provider of engineQueries.getEnabledProviders('opencode')) {
		// Custom OpenAI-compatible providers carry their own endpoint; see buildCustomProviders.
		if (provider.api_url) {
			enabled.push(provider.slug);
			continue;
		}
		const account = engineQueries.getActiveAccount(provider.id);
		if (!account) continue;
		enabled.push(provider.slug);

		let shared: Record<string, string> = {};
		try {
			shared = JSON.parse(provider.options || '{}');
		} catch {
			shared = {};
		}
		const envNames = catalog.find(entry => entry.id === provider.slug)?.env ?? [];
		const credentials = parseCredentialMap(account.credential);
		const values: Record<string, string> = {};
		if (credentials) {
			// Multi-secret account: every env var it needs; the provider's shared
			// options fill in what the account leaves out (e.g. a region default).
			for (const name of envNames) {
				const value = credentials[name] ?? shared[name];
				if (value) values[name] = value;
			}
		} else {
			if (envNames[0]) values[envNames[0]] = account.credential;
			else values.API_KEY = account.credential;
			for (const name of envNames.slice(1)) {
				if (shared[name]) values[name] = shared[name];
			}
		}

		const options: Record<string, string> = {};
		for (const [name, value] of Object.entries(values)) {
			const setting = settingForEnv(name);
			if (setting && !(setting in options)) options[setting] = value;
		}
		if (Object.keys(options).length > 0) providers[provider.slug] = { options };
	}

	return { enabled, providers };
}

interface CustomProvidersCache {
	revision: number;
	providers: Record<string, unknown>;
}

let customProvidersCache: CustomProvidersCache | null = null;

/**
 * Custom OpenAI-compatible providers (`api_url` set). Unlike catalog providers
 * these need their package, endpoint and model list spelled out. A provider
 * whose models were never stored is asked for them at `/models` — a network
 * call, so the result is cached until the engine config revision moves.
 */
async function buildCustomProviders(): Promise<Record<string, unknown>> {
	const revision = getEngineConfigRevision();
	if (customProvidersCache?.revision === revision) return customProvidersCache.providers;

	const section: Record<string, unknown> = {};
	for (const provider of engineQueries.getEnabledProviders('opencode')) {
		if (!provider.api_url) continue;

		// The active account authenticates the endpoint and fills `${VAR}`
		// placeholders in the base URL. Multi-secret providers (e.g. Cloudflare
		// Workers AI, whose URL embeds ${CLOUDFLARE_ACCOUNT_ID} and whose bearer is
		// CLOUDFLARE_API_KEY) store every secret as a JSON bundle; single-key
		// providers store a raw string.
		const account = engineQueries.getActiveAccount(provider.id);
		let baseURL = provider.api_url;
		let apiKey: string | undefined;
		if (account?.credential) {
			const credentials = parseCredentialMap(account.credential);
			if (credentials) {
				baseURL = baseURL.replace(/\$\{(\w+)\}/g, (_m, name) => credentials[name] ?? '');
				const keys = Object.keys(credentials);
				const tokenKey = keys.find(k => /API[_-]?(?:KEY|TOKEN)$/i.test(k)) ?? keys.find(k => /(?:KEY|TOKEN)$/i.test(k));
				if (tokenKey) apiKey = credentials[tokenKey];
			} else {
				apiKey = account.credential;
			}
		}

		// Per-model limits live in `modelLimits`; provider-level
		// contextLimit/outputLimit remain a fallback for older rows.
		let defaultContext = 128000;
		let defaultOutput = 16384;
		let modelLimits: Record<string, { context?: number; output?: number }> = {};
		let modelNames: Record<string, string> = {};
		let hidden = new Set<string>();
		let stored: string[] = [];
		try {
			const opts = JSON.parse(provider.options || '{}') as {
				models?: string[];
				modelNames?: Record<string, string>;
				hiddenModels?: string[];
				modelLimits?: Record<string, { context?: number; output?: number }>;
				contextLimit?: number;
				outputLimit?: number;
			};
			if (opts.contextLimit) defaultContext = opts.contextLimit;
			if (opts.outputLimit) defaultOutput = opts.outputLimit;
			if (opts.modelLimits) modelLimits = opts.modelLimits;
			if (opts.modelNames) modelNames = opts.modelNames;
			if (opts.hiddenModels) hidden = new Set(opts.hiddenModels);
			if (opts.models) stored = opts.models;
		} catch {
			// malformed options — proceed to auto-discover
		}

		const models: Record<string, { name: string; limit: { context: number; output: number } }> = {};
		// `advertisedContext` comes from discovery: many OpenAI-compatible
		// gateways report `context_window`/`context_length` on /models.
		const addModel = (id: string, advertisedContext?: number) => {
			const limit = modelLimits[id];
			models[id] = {
				name: modelNames[id] || id,
				limit: { context: limit?.context || advertisedContext || defaultContext, output: limit?.output || defaultOutput }
			};
		};

		for (const id of stored) {
			if (!hidden.has(id)) addModel(id);
		}

		if (Object.keys(models).length === 0) {
			try {
				const res = await fetch(`${baseURL.replace(/\/+$/, '')}/models`, {
					headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
					signal: AbortSignal.timeout(3000)
				});
				if (res.ok) {
					const body = await res.json() as { data?: { id: string; context_window?: number; context_length?: number }[] };
					for (const m of body.data ?? []) addModel(m.id, m.context_window || m.context_length);
				}
			} catch {
				// Provider may not be running — it simply offers no models.
			}
		}

		const options: Record<string, unknown> = { baseURL };
		if (apiKey) options.apiKey = apiKey;
		// Read back by models.ts to keep the user's order in the picker.
		const order = stored.filter(id => !hidden.has(id));
		if (order.length > 0) options.clopenModelOrder = order;
		section[provider.slug] = {
			npm: provider.npm || '@ai-sdk/openai-compatible',
			name: provider.name,
			options,
			models
		};
	}

	customProvidersCache = { revision, providers: section };
	return section;
}

/**
 * What the internal `clopen-mcp` bridge exposes, as a short stable hash.
 *
 * The bridge is ONE config entry — one URL, one token — so toggling an internal
 * connector changes no byte of the config, and Open Code would keep the tool
 * list it read when it connected (the bridge binds its tool set at MCP-session
 * initialize and never sends `list_changed`). Carrying the exposed set in the
 * bridge URL makes a toggle a config change, which Open Code answers by
 * reconnecting.
 */
function internalBridgeExposure(): string {
	return hashText(getEnabledServerNames()
		.sort()
		.map(name => `${name}(${getEnabledToolsForServer(name).sort().join(',')})`)
		.join('|'));
}

/** Short, stable FNV-1a hex hash. */
export function hashText(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16);
}

/** MCP servers and subagents a project contributes from its own repository. */
export interface ProjectExtras {
	agents: Record<string, OpenCodeInlineAgent>;
	mcp: Record<string, OpenCodeMcpServerConfig>;
}

/**
 * Open Code tools Clopen does not offer.
 *
 * `execute` is Code Mode: it hides tools behind scripts the chat cannot show,
 * and with it off its namespaces surface as plain tools — automation already
 * off, and Open Code's own session/worktree/model management and media
 * generation, which would act on Open Code's state behind Clopen's back. MCP
 * resource listing and reading stay: they are the counterparts of the tools
 * other engines get. `skill` loads Open Code's own skills, and Open Code is
 * given none (see {@link NATIVE_SKILLS_OFF}).
 */
export const WITHHELD_TOOLS = [
	'execute',
	'skill',
	'classify',
	'generate_image',
	'generate_video',
	'opencode_session_*',
	'opencode_worktree_*',
	'opencode_models',
	'opencode_list_mcp_events'
];

/**
 * Open Code finds skills on its own — its built-ins, and every `skills` folder
 * under `~/.agents`, `~/.claude` and the repository's `.agents`, `.claude` and
 * `.opencode` — and lists them in the system prompt. None of that may reach a
 * session: Clopen gives OpenCode its skills in the prompt, per Profile and as
 * switched on in Settings → Skills (repository skills through the project
 * bridge), so a natively found skill was offered even after the user switched
 * it off. The skills from `~/.agents`/`~/.claude` are added by an Open Code
 * plugin that runs after Clopen's, so a plugin `skill.transform` cannot remove
 * them; the `skill.use` policy is what the prompt's skill list is filtered by.
 */
export const NATIVE_SKILLS_OFF = { action: 'skill.use', resource: '*', effect: 'deny' } as const;

/**
 * The full content of the host's `opencode.json`.
 *
 * `extras` are the repository contributions of the projects the host has
 * served; another project's entries are denied per session, like a Profile's.
 */
export async function buildHostConfig(extras: Iterable<ProjectExtras> = []): Promise<Record<string, unknown>> {
	const catalog = buildCatalogProviders();
	const custom = await buildCustomProviders();

	const mcp: Record<string, OpenCodeMcpServerConfig> = {};
	const agents: Record<string, OpenCodeInlineAgent> = {};
	for (const extra of extras) {
		Object.assign(mcp, extra.mcp);
		Object.assign(agents, extra.agents);
	}
	// Installed servers and subagents win a name clash with a project's own.
	const installed = getOpenCodeMcpConfig();
	if (installed['clopen-mcp']) {
		installed['clopen-mcp'] = { ...installed['clopen-mcp'], url: `${installed['clopen-mcp'].url}&exposure=${internalBridgeExposure()}` };
	}
	Object.assign(mcp, installed);
	Object.assign(agents, await buildOpenCodeAgentCatalog());

	return {
		// Every provider but the ones Clopen enabled is off, as with Open Code 1.
		enabled_providers: catalog.enabled,
		...(Object.keys({ ...catalog.providers, ...custom }).length > 0 && { provider: { ...catalog.providers, ...custom } }),
		...(Object.keys(mcp).length > 0 && { mcp: { servers: mcp } }),
		...(Object.keys(agents).length > 0 && { agent: agents }),
		permissions: WITHHELD_TOOLS.map(action => ({ action, resource: '*', effect: 'deny' })),
		policies: [NATIVE_SKILLS_OFF],
		// Clopen renders TodoWrite; Open Code 2 ships it off.
		experimental: { todo: true },
		automations: false,
		share: 'disabled',
		update: 'disable'
	};
}

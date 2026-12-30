/**
 * Every engine account, described the same way for usage and quota.
 *
 * Eight engines store credentials eight ways, and most of them can sign into
 * many providers. This module is the one place that reads them all and answers,
 * per account: which provider is it, is it a subscription or a pay-per-token
 * key, and which quota source (if any) can say what is left on it.
 *
 * The quota source depends on the credential, not the engine: a ChatGPT
 * sign-in is read from ChatGPT whether Codex, Pi or Cline holds it; an
 * OpenRouter key is read from OpenRouter whether it sits in OpenCode, Qwen,
 * Pi or Cline.
 */

import { engineQueries, type EngineAccount, type EngineProvider } from '$backend/database/queries/engine-queries';
import { parseClaudeCredential } from '$backend/engine/adapters/claude/oauth';
import { parseCodexCredential } from '$backend/engine/adapters/codex/credential';
import { parsePiCredential } from '$backend/engine/adapters/pi/credential';
import { parseClineCredential } from '$backend/engine/adapters/cline/credential';
import { parseQwenCredential } from '$backend/engine/adapters/qwen/credential';
import { parseGrokBuildCredential } from '$backend/engine/adapters/grok-build/credential';
import { parseCredentialMap } from '$backend/engine/adapters/opencode/endpoint';
import type { EngineType } from '$shared/types/unified';
import type { QuotaSourceId, UsageBillingKind } from '$shared/types/usage';
import { quotaSourceFor, sourceLabel } from './quota/registry';

export interface UsageAccount {
	engine: EngineType;
	account: EngineAccount;
	/** `engine:accountId` — the key quota snapshots are stored under. */
	key: string;
	/** Provider the account signs into, in the engine's own vocabulary. */
	provider: string;
	providerLabel: string;
	/** How the account authenticates: an API key, or a sign-in (OAuth / token). */
	auth: 'api_key' | 'oauth' | 'setup-token';
	billingKind: UsageBillingKind;
	source: QuotaSourceId;
	/** Base URL the provider was configured with, when the account carries one. */
	baseUrl: string | null;
}

const PROVIDER_LABELS: Record<string, string> = {
	anthropic: 'Anthropic',
	'claude-code': 'Claude',
	'openai-codex': 'ChatGPT',
	'openai-chatgpt': 'ChatGPT',
	openai: 'OpenAI',
	'github-copilot': 'GitHub Copilot',
	github: 'GitHub Copilot',
	openrouter: 'OpenRouter',
	'ollama-cloud': 'Ollama Cloud',
	deepseek: 'DeepSeek',
	moonshotai: 'Moonshot AI',
	'moonshotai-cn': 'Moonshot AI (China)',
	'kimi-for-coding': 'Kimi for Coding',
	'kimi-coding': 'Kimi for Coding',
	zai: 'Z.ai',
	'zai-coding-plan': 'Z.ai Coding Plan',
	zhipuai: 'Zhipu AI',
	'zhipuai-coding-plan': 'Zhipu AI Coding Plan',
	minimax: 'MiniMax',
	'minimax-cn': 'MiniMax (China)',
	opencode: 'OpenCode Zen',
	'opencode-go': 'OpenCode Go',
	'dashscope-intl': 'Alibaba DashScope',
	'dashscope-cn': 'Alibaba DashScope (China)',
	fireworks: 'Fireworks',
	'grok-build': 'Grok Build',
	cline: 'Cline',
	google: 'Google',
	groq: 'Groq',
	nvidia: 'NVIDIA',
	xai: 'xAI',
	mistral: 'Mistral',
};

export function providerLabel(provider: string, fallback?: string | null): string {
	if (PROVIDER_LABELS[provider]) return PROVIDER_LABELS[provider];
	if (fallback) return fallback;
	const source = quotaSourceFor(provider, 'api_key');
	if (source !== 'none') return sourceLabel(source);
	return provider.split(/[-_]/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function apiKeySource(provider: string): QuotaSourceId {
	return quotaSourceFor(provider, 'api_key');
}

function describe(engine: EngineType, account: EngineAccount, providerRow: EngineProvider | null): UsageAccount {
	const base = { engine, account, key: `${engine}:${account.id}` };

	switch (engine) {
		case 'claude-code': {
			const cred = parseClaudeCredential(account.credential);
			return {
				...base,
				provider: 'anthropic',
				providerLabel: 'Claude',
				auth: cred?.kind === 'oauth' ? 'oauth' : 'setup-token',
				billingKind: 'subscription',
				source: 'claude',
				baseUrl: null,
			};
		}
		case 'codex': {
			const cred = parseCodexCredential(account.credential);
			const chatgpt = cred?.kind === 'chatgpt';
			return {
				...base,
				provider: chatgpt ? 'openai-codex' : 'openai',
				providerLabel: chatgpt ? 'ChatGPT' : 'OpenAI',
				auth: chatgpt ? 'oauth' : 'api_key',
				billingKind: chatgpt ? 'subscription' : 'api',
				source: chatgpt ? 'chatgpt' : 'none',
				baseUrl: null,
			};
		}
		case 'copilot':
			return {
				...base,
				provider: 'github-copilot',
				providerLabel: 'GitHub Copilot',
				auth: 'oauth',
				billingKind: 'subscription',
				source: 'github-copilot',
				baseUrl: null,
			};
		case 'grok-build':
			return {
				...base,
				provider: 'grok-build',
				providerLabel: 'Grok Build',
				auth: 'api_key',
				billingKind: 'subscription',
				source: 'none',
				baseUrl: null,
			};
		case 'qwen': {
			const cred = parseQwenCredential(account.credential);
			return {
				...base,
				provider: cred.preset,
				providerLabel: providerLabel(cred.preset),
				auth: 'api_key',
				billingKind: 'api',
				source: apiKeySource(cred.preset),
				baseUrl: null,
			};
		}
		case 'pi': {
			const cred = parsePiCredential(account.credential);
			const provider = cred?.provider ?? 'pi';
			const oauth = cred?.credential.type === 'oauth';
			return {
				...base,
				provider,
				providerLabel: providerLabel(provider),
				auth: oauth ? 'oauth' : 'api_key',
				billingKind: oauth ? 'subscription' : 'api',
				source: quotaSourceFor(provider, oauth ? 'oauth' : 'api_key'),
				baseUrl: null,
			};
		}
		case 'cline': {
			const cred = parseClineCredential(account.credential);
			const provider = cred?.provider ?? 'cline';
			const oauth = cred?.authMethod === 'oauth';
			return {
				...base,
				provider,
				providerLabel: providerLabel(provider),
				auth: oauth ? 'oauth' : 'api_key',
				billingKind: oauth ? 'subscription' : 'api',
				source: quotaSourceFor(provider, oauth ? 'oauth' : 'api_key'),
				baseUrl: cred?.baseUrl ?? null,
			};
		}
		case 'opencode': {
			const provider = providerRow?.slug ?? 'opencode';
			return {
				...base,
				provider,
				providerLabel: providerLabel(provider, providerRow?.name),
				auth: 'api_key',
				billingKind: 'api',
				source: apiKeySource(provider),
				baseUrl: providerRow?.api_url ?? null,
			};
		}
	}
}

/** One account, described. Null when it no longer exists. */
export function describeUsageAccount(engine: EngineType, accountId: number): UsageAccount | null {
	const account = engineQueries.getAccount(accountId);
	if (!account) return null;
	return describe(engine, account, engineQueries.getProvider(account.provider_id));
}

/** Every account of every engine. */
export function listUsageAccounts(): UsageAccount[] {
	const out: UsageAccount[] = [];
	for (const provider of engineQueries.getProvidersWithAccounts()) {
		for (const account of provider.accounts) {
			out.push(describe(provider.engine_type, account, provider));
		}
	}
	return out;
}

/** How a turn on this account is paid for — decides whether its USD is "API-equivalent". */
export function billingKindFor(engine: EngineType, accountId: number | null | undefined): UsageBillingKind {
	if (!accountId) return engine === 'claude-code' || engine === 'copilot' || engine === 'grok-build' ? 'subscription' : 'api';
	return describeUsageAccount(engine, accountId)?.billingKind ?? 'api';
}

/**
 * Non-secret settings stored with an API key (Cloudflare's account id,
 * a custom base URL…), by env-var name.
 */
export function credentialEnvOf(usageAccount: UsageAccount): Record<string, string> {
	const { engine, account } = usageAccount;
	switch (engine) {
		case 'opencode':
			return parseCredentialMap(account.credential) ?? {};
		case 'pi': {
			const cred = parsePiCredential(account.credential)?.credential;
			return cred?.type === 'api_key' ? { ...(cred.env ?? {}) } as Record<string, string> : {};
		}
		case 'cline':
			return { ...(parseClineCredential(account.credential)?.fields ?? {}) };
		default:
			return {};
	}
}

/**
 * The API key an account holds, for sources that read quota with one.
 * OpenCode stores either the raw key or a map of env vars (Cloudflare and
 * Bedrock need several); the key is the entry named like one.
 */
export function apiKeyOf(usageAccount: UsageAccount): string | null {
	const { engine, account } = usageAccount;
	switch (engine) {
		case 'qwen':
			return parseQwenCredential(account.credential).apiKey || null;
		case 'pi': {
			const cred = parsePiCredential(account.credential)?.credential;
			return cred?.type === 'api_key' ? cred.key ?? null : null;
		}
		case 'cline':
			return parseClineCredential(account.credential)?.apiKey ?? null;
		case 'grok-build':
			return parseGrokBuildCredential(account.credential)?.apiKey ?? null;
		case 'codex': {
			const cred = parseCodexCredential(account.credential);
			return cred?.kind === 'api_key' ? cred.apiKey : null;
		}
		case 'opencode': {
			const map = parseCredentialMap(account.credential);
			if (!map) return account.credential.trim() || null;
			const keyed = Object.entries(map).find(([name]) => /(_API_KEY|_KEY|_TOKEN)$/.test(name));
			return keyed?.[1] ?? Object.values(map)[0] ?? null;
		}
		default:
			return null;
	}
}

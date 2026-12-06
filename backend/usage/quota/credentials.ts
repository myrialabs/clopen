/**
 * The credential a quota read needs, fresh.
 *
 * Signed-in accounts hold short-lived access tokens. Each engine already has
 * the one code path allowed to renew its tokens — rotating refresh tokens are
 * revoked when spent twice, so a second, independent refresher would log the
 * account out. Quota reads go through those same paths:
 *
 *   - Claude Code: `ensureFreshClaudeToken` (adapters/claude/oauth.ts).
 *   - Pi: its `ModelRuntime.getAuth`, over the DB-backed credential store.
 *   - Cline: `resolveClineAuth`.
 *   - Codex: the CLI owns the copy in `auth.json` and renews it while it runs;
 *     that copy is read, never renewed here. Any other ChatGPT account's only
 *     copy is its DB row, which is renewed here and written back, so the CLI
 *     picks the fresh one up when that account is switched to.
 */

import { engineQueries, type EngineAccount } from '$backend/database/queries/engine-queries';
import { createKeyedLock } from '$backend/utils/keyed-lock';
import { ensureFreshClaudeToken, parseClaudeCredential } from '$backend/engine/adapters/claude/oauth';
import { parseCodexCredential, readAuthJson, serializeCodexCredential } from '$backend/engine/adapters/codex/credential';
import { DbCredentialStore, parsePiCredential } from '$backend/engine/adapters/pi/credential';
import { createPiRuntime } from '$backend/engine/adapters/pi/presets';
import { parseClineCredential, resolveClineAuth } from '$backend/engine/adapters/cline/credential';
import { apiKeyOf, credentialEnvOf, type UsageAccount } from '../accounts';
import { debug } from '$shared/utils/logger';

export type QuotaCredential =
	| { kind: 'claude'; accessToken: string }
	| { kind: 'chatgpt'; accessToken: string; accountId: string | null }
	| { kind: 'github'; token: string; enterpriseDomain: string | null }
	| { kind: 'api_key'; apiKey: string; baseUrl: string | null; env: Record<string, string> };

/** The credential cannot read quota; signing in again is the fix. */
export class NeedsReauthError extends Error {}

// ============================================================================
// ChatGPT (Codex) token handling
// ============================================================================

const CHATGPT_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CHATGPT_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CHATGPT_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** The payload of a JWT, or null. Signature unchecked — used only to read expiry and ids. */
export function decodeJwt(token: string): Record<string, unknown> | null {
	const part = token.split('.')[1];
	if (!part) return null;
	try {
		return JSON.parse(Buffer.from(part, 'base64url').toString('utf-8')) as Record<string, unknown>;
	} catch {
		return null;
	}
}

function jwtExpiresAt(token: string): number | null {
	const exp = decodeJwt(token)?.exp;
	return typeof exp === 'number' ? exp * 1000 : null;
}

interface CodexAuthJson {
	auth_mode?: string;
	OPENAI_API_KEY?: string | null;
	tokens?: { id_token?: string; access_token?: string; refresh_token?: string; account_id?: string };
	last_refresh?: string;
}

const withCodexLock = createKeyedLock<number>();

async function refreshChatGptAuthJson(accountId: number): Promise<CodexAuthJson | null> {
	return withCodexLock(accountId, async () => {
		const cred = parseCodexCredential(engineQueries.getAccount(accountId)?.credential ?? '');
		if (cred?.kind !== 'chatgpt') return null;
		const auth = JSON.parse(cred.authJson) as CodexAuthJson;
		const access = auth.tokens?.access_token;
		const expiresAt = access ? jwtExpiresAt(access) : null;
		if (access && expiresAt && expiresAt - Date.now() > CHATGPT_REFRESH_MARGIN_MS) return auth;
		const refreshToken = auth.tokens?.refresh_token;
		if (!refreshToken) return auth;

		const response = await fetch(CHATGPT_TOKEN_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CHATGPT_CLIENT_ID }),
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) {
			debug.warn('usage', `ChatGPT token refresh for Codex account ${accountId} failed (${response.status})`);
			return auth;
		}
		const tokens = await response.json() as { access_token?: string; refresh_token?: string; id_token?: string };
		if (!tokens.access_token) return auth;
		const next: CodexAuthJson = {
			...auth,
			tokens: {
				...auth.tokens,
				access_token: tokens.access_token,
				...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
				...(tokens.id_token ? { id_token: tokens.id_token } : {}),
			},
			last_refresh: new Date().toISOString(),
		};
		engineQueries.updateAccountCredential(accountId, serializeCodexCredential({ kind: 'chatgpt', authJson: JSON.stringify(next, null, 2) }));
		debug.log('usage', `Refreshed ChatGPT token for Codex account ${accountId}`);
		return next;
	});
}

async function codexChatGptCredential(account: EngineAccount): Promise<QuotaCredential> {
	const cred = parseCodexCredential(account.credential);
	if (cred?.kind !== 'chatgpt') throw new NeedsReauthError('Not a ChatGPT sign-in');
	const stored = JSON.parse(cred.authJson) as CodexAuthJson;
	const accountId = stored.tokens?.account_id ?? null;

	// The CLI's live copy belongs to this account: read it, leave renewing to the CLI.
	const disk = readAuthJson();
	if (disk) {
		try {
			const live = JSON.parse(disk) as CodexAuthJson;
			if (live.tokens?.access_token && live.tokens.account_id && live.tokens.account_id === accountId) {
				return { kind: 'chatgpt', accessToken: live.tokens.access_token, accountId };
			}
		} catch {
			// unreadable — use the stored copy
		}
	}

	const fresh = await refreshChatGptAuthJson(account.id);
	const accessToken = fresh?.tokens?.access_token;
	if (!accessToken) throw new NeedsReauthError('This ChatGPT sign-in has no token. Sign in again.');
	return { kind: 'chatgpt', accessToken, accountId };
}

// ============================================================================
// Resolution
// ============================================================================

async function piOAuthCredential(account: EngineAccount, provider: string): Promise<Record<string, unknown>> {
	try {
		const runtime = await createPiRuntime(new DbCredentialStore([account]));
		await runtime.getAuth(provider);
	} catch (error) {
		debug.warn('usage', `Pi token refresh for account ${account.id} failed (using stored token):`, error);
	}
	const cred = parsePiCredential(engineQueries.getAccount(account.id)?.credential)?.credential;
	if (cred?.type !== 'oauth') throw new NeedsReauthError('Not a sign-in');
	return cred as unknown as Record<string, unknown>;
}

async function clineOAuthCredential(account: EngineAccount): Promise<Record<string, unknown>> {
	try {
		await resolveClineAuth(account);
	} catch (error) {
		debug.warn('usage', `Cline token refresh for account ${account.id} failed (using stored token):`, error);
	}
	const oauth = parseClineCredential(engineQueries.getAccount(account.id)?.credential)?.oauth;
	if (!oauth?.access) throw new NeedsReauthError('Not a sign-in');
	return oauth as unknown as Record<string, unknown>;
}

function str(value: unknown): string | null {
	return typeof value === 'string' && value ? value : null;
}

/** The credential `usageAccount`'s quota source reads with. Throws NeedsReauthError when it has none. */
export async function resolveQuotaCredential(usageAccount: UsageAccount): Promise<QuotaCredential> {
	const { engine, account, source, provider } = usageAccount;

	if (usageAccount.auth === 'api_key') {
		const apiKey = apiKeyOf(usageAccount);
		if (!apiKey) throw new NeedsReauthError('This account has no API key.');
		return { kind: 'api_key', apiKey, baseUrl: usageAccount.baseUrl, env: credentialEnvOf(usageAccount) };
	}

	switch (engine) {
		case 'claude-code': {
			if (parseClaudeCredential(account.credential)?.kind !== 'oauth') {
				throw new NeedsReauthError('Added with a setup token, which cannot read usage limits. Sign in again to see them.');
			}
			const token = await ensureFreshClaudeToken(account.id);
			if (!token) throw new NeedsReauthError('Sign in again.');
			return { kind: 'claude', accessToken: token };
		}
		case 'codex':
			return codexChatGptCredential(account);
		case 'copilot':
			return { kind: 'github', token: account.credential.trim(), enterpriseDomain: null };
		case 'cline':
			// A Cline account reads its own plan and credits with the token the
			// Cline SDK formats for it (`workos:…`), refreshed on the way.
			if (source === 'cline') {
				const auth = await resolveClineAuth(account);
				if (!auth.apiKey) throw new NeedsReauthError('Sign in to Cline again.');
				return { kind: 'api_key', apiKey: auth.apiKey, baseUrl: null, env: {} };
			}
			// falls through
		case 'pi': {
			const oauth = engine === 'pi'
				? await piOAuthCredential(account, provider)
				: await clineOAuthCredential(account);
			const access = str(oauth.access);
			if (!access) throw new NeedsReauthError('Sign in again.');
			if (source === 'claude') return { kind: 'claude', accessToken: access };
			if (source === 'chatgpt') return { kind: 'chatgpt', accessToken: access, accountId: str(oauth.accountId) };
			// Pi's Copilot sign-in keeps the GitHub token as `refresh`; `access` is the short Copilot token.
			if (source === 'github-copilot') return { kind: 'github', token: str(oauth.refresh) ?? access, enterpriseDomain: str(oauth.enterpriseUrl) };
			return { kind: 'api_key', apiKey: access, baseUrl: usageAccount.baseUrl, env: {} };
		}
		default:
			throw new NeedsReauthError('No credential that can read usage.');
	}
}

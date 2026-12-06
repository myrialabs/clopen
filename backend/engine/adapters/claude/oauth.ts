/**
 * Claude sign-in (OAuth PKCE) and the account credential it produces.
 *
 * Accounts used to be created with `claude setup-token`, which mints a
 * long-lived token with the inference scope only. That token runs chats but
 * cannot read the account's usage limits — Anthropic answers the usage
 * endpoint with "OAuth token does not meet scope requirement user:profile".
 * Signing in with the same OAuth client Claude Code uses, and the full scope
 * set, gives a token that can do both; the price is that it expires after a
 * few hours, so Clopen keeps the refresh token and renews it before a turn.
 *
 * `engine_accounts.credential` for a Claude account is therefore one of:
 *   - `{"kind":"oauth","access":…,"refresh":…,"expires":<ms>}` — signed in here;
 *   - a raw `sk-ant-oat01-…` string — a setup token from before. Still runs
 *     chats; its usage reads as "sign in again".
 */

import { randomBytes } from 'crypto';
import { engineQueries, type EngineAccount } from '$backend/database/queries/engine-queries';
import { createKeyedLock } from '$backend/utils/keyed-lock';
import { debug } from '$shared/utils/logger';

/** Claude Code's public OAuth client. */
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
/** Anthropic's own page that shows the code to paste — Clopen may not be reachable from the browser. */
const REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback';
const SCOPES = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';

/** Renew when less than this is left, so a long turn never outlives its token. */
const REFRESH_MARGIN_MS = 2 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;

export interface ClaudeOAuthCredential {
	kind: 'oauth';
	access: string;
	refresh: string;
	/** Epoch ms the access token stops working. */
	expires: number;
}

export interface ClaudeSetupTokenCredential {
	kind: 'setup-token';
	token: string;
}

export type ClaudeCredential = ClaudeOAuthCredential | ClaudeSetupTokenCredential;

export function parseClaudeCredential(stored: string | null | undefined): ClaudeCredential | null {
	const value = stored?.trim();
	if (!value) return null;
	if (value.startsWith('{')) {
		try {
			const parsed = JSON.parse(value) as Partial<ClaudeOAuthCredential>;
			if (parsed.kind === 'oauth' && typeof parsed.access === 'string' && typeof parsed.refresh === 'string') {
				return { kind: 'oauth', access: parsed.access, refresh: parsed.refresh, expires: Number(parsed.expires) || 0 };
			}
		} catch {
			// fall through
		}
		return null;
	}
	return { kind: 'setup-token', token: value };
}

export function serializeClaudeCredential(credential: ClaudeOAuthCredential): string {
	return JSON.stringify(credential);
}

/** The bearer token a chat runs with, as stored (no refresh). */
export function claudeAccessToken(stored: string | null | undefined): string | null {
	const parsed = parseClaudeCredential(stored);
	if (!parsed) return null;
	return parsed.kind === 'oauth' ? parsed.access : parsed.token;
}

// ============================================================================
// Sign-in
// ============================================================================

export interface ClaudeAuthorization {
	url: string;
	/** PKCE verifier; also sent as `state`, which Anthropic echoes after the `#`. */
	verifier: string;
}

async function challengeOf(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
	return Buffer.from(digest).toString('base64url');
}

export async function createClaudeAuthorization(): Promise<ClaudeAuthorization> {
	const verifier = randomBytes(32).toString('base64url');
	const params = new URLSearchParams({
		code: 'true',
		client_id: CLIENT_ID,
		response_type: 'code',
		redirect_uri: REDIRECT_URI,
		scope: SCOPES,
		code_challenge: await challengeOf(verifier),
		code_challenge_method: 'S256',
		state: verifier,
	});
	return { url: `${AUTHORIZE_URL}?${params.toString()}`, verifier };
}

/**
 * What the user pasted: the bare code, Anthropic's "code#state", or the whole
 * callback URL.
 */
export function parseAuthorizationInput(input: string): { code: string | null; state: string | null } {
	const value = input.trim();
	if (!value) return { code: null, state: null };
	try {
		const url = new URL(value);
		return { code: url.searchParams.get('code'), state: url.searchParams.get('state') };
	} catch {
		// not a URL
	}
	if (value.includes('#')) {
		const [code, state] = value.split('#', 2);
		return { code: code?.trim() || null, state: state?.trim() || null };
	}
	if (value.includes('code=')) {
		const params = new URLSearchParams(value);
		return { code: params.get('code'), state: params.get('state') };
	}
	return { code: value, state: null };
}

async function postToken(body: Record<string, string>): Promise<ClaudeOAuthCredential> {
	const response = await fetch(TOKEN_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const text = await response.text();
	if (!response.ok) {
		let message = text.slice(0, 200);
		try {
			const parsed = JSON.parse(text) as { error_description?: string; error?: string | { message?: string } };
			message = parsed.error_description
				|| (typeof parsed.error === 'string' ? parsed.error : parsed.error?.message)
				|| message;
		} catch {
			// keep the raw text
		}
		throw new Error(`Claude sign-in failed (${response.status}): ${message}`);
	}
	const data = JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number };
	if (!data.access_token || !data.refresh_token) throw new Error('Claude sign-in returned no token');
	return {
		kind: 'oauth',
		access: data.access_token,
		refresh: data.refresh_token,
		expires: Date.now() + (data.expires_in ?? 3600) * 1000,
	};
}

export async function exchangeClaudeCode(input: string, verifier: string): Promise<ClaudeOAuthCredential> {
	const { code, state } = parseAuthorizationInput(input);
	if (!code) throw new Error('Paste the code Claude shows after you sign in');
	if (state && state !== verifier) throw new Error('That code belongs to a different sign-in. Start again and paste the new code.');
	return postToken({
		grant_type: 'authorization_code',
		client_id: CLIENT_ID,
		code,
		state: state ?? verifier,
		redirect_uri: REDIRECT_URI,
		code_verifier: verifier,
	});
}

// ============================================================================
// Refresh
// ============================================================================

/**
 * Anthropic rotates the refresh token on every refresh and revokes the grant
 * when one is spent twice, so every refresh of an account — a chat, a quota
 * read, a model list — goes through this one chain.
 */
const withAccountLock = createKeyedLock<number>();

/**
 * Make sure an OAuth account's access token has at least REFRESH_MARGIN_MS
 * left, renewing and saving it if not. Returns the token to use. A setup-token
 * account is returned as is — it does not expire on this schedule.
 *
 * A failed refresh keeps the stored token: it may still have minutes left, and
 * if not the turn fails with Anthropic's own message, which says to sign in.
 */
export async function ensureFreshClaudeToken(accountId: number, opts: { force?: boolean } = {}): Promise<string | null> {
	const account = engineQueries.getAccount(accountId);
	const parsed = parseClaudeCredential(account?.credential);
	if (!account || !parsed) return null;
	if (parsed.kind === 'setup-token') return parsed.token;
	if (!opts.force && parsed.expires - Date.now() > REFRESH_MARGIN_MS) return parsed.access;

	return withAccountLock(accountId, async () => {
		// The row, not the snapshot above: a refresh that just finished must be seen.
		const current = parseClaudeCredential(engineQueries.getAccount(accountId)?.credential);
		if (!current) return null;
		if (current.kind === 'setup-token') return current.token;
		if (!opts.force && current.expires - Date.now() > REFRESH_MARGIN_MS) return current.access;
		try {
			const next = await postToken({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: current.refresh });
			engineQueries.updateAccountCredential(accountId, serializeClaudeCredential(next));
			debug.log('engine', `Claude: refreshed OAuth token for account ${accountId}`);
			return next.access;
		} catch (error) {
			debug.warn('engine', `Claude: token refresh failed for account ${accountId} (using stored token):`, error);
			return current.access;
		}
	});
}

/** Refresh the account a chat is about to run on, or the active one. */
export async function ensureFreshClaudeAccount(accountId?: number): Promise<void> {
	const account: EngineAccount | null = accountId !== undefined
		? engineQueries.getAccount(accountId)
		: engineQueries.getActiveAccountForEngine('claude-code');
	if (account) await ensureFreshClaudeToken(account.id);
}

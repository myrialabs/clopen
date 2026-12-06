/**
 * Usage service — the one entry point the rest of the backend talks to.
 *
 *   - `recordTurn` is called by the stream-manager when a turn reports what it
 *     spent: it works out the turn's own share (engines that report running
 *     totals), writes the ledger, checks budgets, and schedules a quota read
 *     for the account that just spent.
 *   - `getAccountQuotas` / `refreshAccount` read provider quotas, cached per
 *     account so the chip and Settings → Usage can ask freely without hammering
 *     providers (Anthropic's usage endpoint rate-limits hard).
 */

import { createHash } from 'crypto';
import { getDatabase } from '$backend/database';
import { engineQueries } from '$backend/database/queries/engine-queries';
import { ws } from '$backend/utils/ws';
import type { EngineType, TurnBilling } from '$shared/types/unified';
import type { AccountQuota, QuotaSnapshot, UsageEntry } from '$shared/types/usage';
import { debug } from '$shared/utils/logger';
import { describeUsageAccount, listUsageAccounts, billingKindFor, type UsageAccount } from './accounts';
import { budgetStore, checkBudgetAlerts } from './budgets';
import { recordEntries, getSessionTotals } from './ledger';
import { readSessionTotals, subtractTotals, writeSessionTotals } from './session-totals';
import { NeedsReauthError, resolveQuotaCredential } from './quota/credentials';
import { RateLimitedError } from './quota/sources';
import { NO_QUOTA_API, readQuotaSource, sourceLabel } from './quota/registry';

/** A snapshot younger than this is served as is. */
const FRESH_MS = 5 * 60 * 1000;
/** A failed or signed-out read is retried sooner, so a fix shows up quickly. */
const FRESH_FAILED_MS = 60 * 1000;
/** A refresh someone asked for still waits this long after the last read. */
const MIN_INTERVAL_MS = 30 * 1000;
/** How long renewing a sign-in may take before the read gives up. */
const CREDENTIAL_TIMEOUT_MS = 30 * 1000;
/** After a turn, wait for the provider's counters to catch up before reading. */
const AFTER_TURN_DELAY_MS = 4 * 1000;

interface CacheEntry {
	snapshot: QuotaSnapshot;
	fetchedAtMs: number;
	/**
	 * Fingerprint of the credential the snapshot was read with. A different
	 * one (signed in again, key replaced, token renewed) makes the snapshot
	 * stale at once, whatever its age.
	 */
	credentialHash: string | null;
}

/** Stored row: the snapshot plus the credential fingerprint it was read with. */
type StoredSnapshot = QuotaSnapshot & { credentialHash?: string | null };

function credentialHashOf(account: UsageAccount): string {
	return createHash('sha256').update(account.account.credential).digest('hex').slice(0, 16);
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<QuotaSnapshot>>();
const cooldownUntil = new Map<string, number>();
const afterTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();
let cacheLoaded = false;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ============================================================================
// Snapshot persistence
// ============================================================================

function loadCache(): void {
	if (cacheLoaded) return;
	cacheLoaded = true;
	try {
		const rows = getDatabase().prepare(`SELECT account_key, data, fetched_at FROM quota_snapshots`).all() as Array<{ account_key: string; data: string; fetched_at: string }>;
		for (const row of rows) {
			try {
				const { credentialHash, ...snapshot } = JSON.parse(row.data) as StoredSnapshot;
				cache.set(row.account_key, { snapshot, fetchedAtMs: Date.parse(row.fetched_at) || 0, credentialHash: credentialHash ?? null });
			} catch {
				// skip a corrupt row; the next read replaces it
			}
		}
	} catch (error) {
		debug.warn('usage', 'Could not load cached quota snapshots:', error);
	}
}

function storeSnapshot(key: string, snapshot: QuotaSnapshot, credentialHash: string): void {
	cache.set(key, { snapshot, fetchedAtMs: Date.parse(snapshot.fetchedAt) || Date.now(), credentialHash });
	try {
		const stored: StoredSnapshot = { ...snapshot, credentialHash };
		getDatabase().prepare(`
			INSERT OR REPLACE INTO quota_snapshots (account_key, identity_key, data, fetched_at) VALUES (?, ?, ?, ?)
		`).run(key, snapshot.identityKey, JSON.stringify(stored), snapshot.fetchedAt);
	} catch (error) {
		debug.warn('usage', 'Could not persist quota snapshot:', error);
	}
}

// ============================================================================
// Quota
// ============================================================================

function baseSnapshot(account: UsageAccount, status: QuotaSnapshot['status'], message: string | null, previous?: QuotaSnapshot): QuotaSnapshot {
	return {
		identityKey: previous?.identityKey ?? `account:${account.key}`,
		source: account.source,
		sourceLabel: sourceLabel(account.source),
		plan: previous?.plan ?? null,
		accountLabel: previous?.accountLabel ?? null,
		// A failed read keeps the last numbers it had, marked by `status`.
		windows: previous?.windows ?? [],
		balances: previous?.balances ?? [],
		stats: previous?.stats ?? [],
		warning: previous?.warning ?? null,
		status,
		message,
		fetchedAt: new Date().toISOString(),
	};
}

async function readSnapshot(account: UsageAccount): Promise<QuotaSnapshot> {
	const previous = cache.get(account.key)?.snapshot;
	if (account.source === 'none') {
		return baseSnapshot(account, 'unsupported', NO_QUOTA_API[account.provider] ?? `${account.providerLabel} has no API that reports what is left.`);
	}
	try {
		// A stuck token refresh must not hold the read (and the chip) forever.
		const credential = await withTimeout(resolveQuotaCredential(account), CREDENTIAL_TIMEOUT_MS, `Signing in to ${sourceLabel(account.source)} took too long.`);
		const result = await readQuotaSource(account.source, credential, account.provider);
		return {
			identityKey: result.identity ?? `account:${account.key}`,
			source: account.source,
			sourceLabel: sourceLabel(account.source),
			plan: result.plan,
			accountLabel: result.accountLabel,
			windows: result.windows,
			balances: result.balances,
			stats: result.stats ?? [],
			warning: result.warning ?? null,
			status: 'ok',
			message: result.message ?? (result.windows.length || result.balances.length || result.stats?.length ? null : 'The provider reported no limits for this account.'),
			fetchedAt: new Date().toISOString(),
		};
	} catch (error) {
		if (error instanceof RateLimitedError) {
			cooldownUntil.set(account.key, error.retryAt);
			return baseSnapshot(account, previous?.status === 'ok' ? 'ok' : 'error', error.message, previous);
		}
		if (error instanceof NeedsReauthError) {
			return { ...baseSnapshot(account, 'needs_reauth', error.message), windows: [], balances: [] };
		}
		debug.warn('usage', `Quota read failed for ${account.key}:`, error);
		return baseSnapshot(account, 'error', error instanceof Error ? error.message : String(error), previous);
	}
}

function refreshUsageAccount(account: UsageAccount, opts: { force?: boolean } = {}): Promise<QuotaSnapshot> {
	loadCache();
	const existing = inflight.get(account.key);
	if (existing) return existing;

	const cached = cache.get(account.key);
	const credentialHash = credentialHashOf(account);
	const credentialChanged = !!cached && cached.credentialHash !== credentialHash;
	const age = cached ? Date.now() - cached.fetchedAtMs : Infinity;
	const coolingDown = (cooldownUntil.get(account.key) ?? 0) > Date.now();
	const healthy = cached?.snapshot.status === 'ok' || cached?.snapshot.status === 'unsupported';
	const freshFor = opts.force ? MIN_INTERVAL_MS : healthy ? FRESH_MS : FRESH_FAILED_MS;
	if (cached && !credentialChanged && (coolingDown || age < freshFor)) {
		return Promise.resolve(cached.snapshot);
	}
	if (credentialChanged) cooldownUntil.delete(account.key);

	const run = readSnapshot(account)
		.then(snapshot => {
			storeSnapshot(account.key, snapshot, credentialHash);
			ws.emit.global('usage:quota-updated', { quota: toAccountQuota(account, snapshot) });
			return snapshot;
		})
		.finally(() => inflight.delete(account.key));
	inflight.set(account.key, run);
	return run;
}

function toAccountQuota(account: UsageAccount, snapshot: QuotaSnapshot | null): AccountQuota {
	return {
		engine: account.engine,
		accountId: account.account.id,
		accountName: account.account.name,
		isActive: account.account.is_active === 1,
		provider: account.provider,
		providerLabel: account.providerLabel,
		billingKind: account.billingKind,
		auth: account.auth,
		identityKey: snapshot?.identityKey ?? `account:${account.key}`,
		snapshot,
		budgets: budgetStore.forAccount(account.engine, account.account.id, account.provider),
	};
}

export const usageService = {
	/**
	 * Every account's quota. Cached snapshots are returned at once; stale ones
	 * are read in the background (and pushed as `usage:quota-updated`), unless
	 * `wait` asks to read them first.
	 */
	async getAccountQuotas(opts: { wait?: boolean; engine?: EngineType } = {}): Promise<AccountQuota[]> {
		loadCache();
		const accounts = listUsageAccounts().filter(a => !opts.engine || a.engine === opts.engine);
		const reads = accounts.map(account => refreshUsageAccount(account).catch(() => null));
		if (opts.wait) await Promise.all(reads);
		return accounts.map(account => toAccountQuota(account, cache.get(account.key)?.snapshot ?? null));
	},

	/** Read one account now (subject to the minimum interval and any provider cooldown). */
	async refreshAccount(engine: EngineType, accountId: number, opts: { force?: boolean } = { force: true }): Promise<AccountQuota | null> {
		const account = describeUsageAccount(engine, accountId);
		if (!account) return null;
		const snapshot = await refreshUsageAccount(account, opts).catch(() => null);
		return toAccountQuota(account, snapshot ?? cache.get(account.key)?.snapshot ?? null);
	},


	/**
	 * Record what a turn spent.
	 *
	 * `resumedFrom` is the engine session this turn continued (null for a new
	 * chat); for `session`-scoped billing the turn's share is its totals minus
	 * the totals recorded for that session. When nothing was recorded for it —
	 * a chat older than usage tracking — or the turn resumed from a point
	 * inside it (an edit), only the turn's own calls are counted.
	 */
	recordTurn(input: {
		engine: EngineType;
		provider: string;
		accountId: number | null;
		accountName: string | null;
		projectId: string | null;
		chatSessionId: string | null;
		billing: TurnBilling;
		sessionKey: string | null;
		resumedFrom: string | null;
		resumedFromPoint: boolean;
	}): void {
		try {
			// A turn on "the engine's active account" carries no id; record it under that account.
			let { accountId, accountName } = input;
			if (!accountId) {
				const active = engineQueries.getActiveAccountForEngine(input.engine);
				if (active) {
					accountId = active.id;
					accountName = active.name;
				}
			}
			// The account names the provider more precisely than the engine row
			// does (Qwen's row is "qwen"; the account says OpenRouter or DashScope).
			const provider = (accountId ? describeUsageAccount(input.engine, accountId)?.provider : null) ?? input.provider;
			const entries = turnEntries(input);
			if (input.billing.scope === 'session' && input.sessionKey) {
				writeSessionTotals(input.engine, input.sessionKey, input.billing.entries);
			}
			if (accountId) scheduleAfterTurnRefresh(input.engine, accountId);
			if (entries.length === 0) return;

			const recorded = recordEntries({
				engine: input.engine,
				provider,
				accountId,
				accountName,
				projectId: input.projectId,
				chatSessionId: input.chatSessionId,
				billingKind: billingKindFor(input.engine, accountId),
				origin: 'live',
			}, entries);
			if (recorded.rows === 0) return;

			ws.emit.global('usage:recorded', {
				chatSessionId: input.chatSessionId,
				engine: input.engine,
				accountId,
				costUsd: recorded.costUsd,
			});
			void checkBudgetAlerts().catch(error => debug.warn('usage', 'Budget check failed:', error));
		} catch (error) {
			// Usage is bookkeeping: it must never break the chat that spent it.
			debug.error('usage', 'Could not record turn usage:', error);
		}
	},

	/**
	 * A turn ended (with or without spend to record) or the engine signalled a
	 * limit: read the account's quota shortly, rather than at the next poll.
	 * No account id means the engine's active account.
	 */
	noteTurnEnded(engine: EngineType, accountId: number | null | undefined): void {
		const id = accountId || engineQueries.getActiveAccountForEngine(engine)?.id;
		if (id) scheduleAfterTurnRefresh(engine, id);
	},

	/**
	 * Engine accounts changed (signed in again, key replaced, added, removed,
	 * switched). Re-read every account whose credential is not the one its
	 * snapshot was read with, drop snapshots of deleted accounts, and tell
	 * clients the account list may have changed.
	 */
	syncAccounts(): void {
		loadCache();
		const accounts = listUsageAccounts();
		const live = new Set(accounts.map(a => a.key));
		for (const key of [...cache.keys()]) {
			if (live.has(key)) continue;
			cache.delete(key);
			try {
				getDatabase().prepare(`DELETE FROM quota_snapshots WHERE account_key = ?`).run(key);
			} catch {
				// nothing to forget
			}
		}
		for (const account of accounts) {
			const cached = cache.get(account.key);
			if (!cached || cached.credentialHash !== credentialHashOf(account)) {
				void refreshUsageAccount(account).catch(() => null);
			}
		}
		ws.emit.global('usage:accounts-changed', {});
	},

	getSessionTotals,
};

function turnEntries(input: { engine: EngineType; billing: TurnBilling; resumedFrom: string | null; resumedFromPoint: boolean }): UsageEntry[] {
	const { billing } = input;
	if (billing.scope === 'turn') return billing.entries;
	if (!input.resumedFrom) return billing.entries;
	const baseline = input.resumedFromPoint ? null : readSessionTotals(input.engine, input.resumedFrom);
	if (!baseline) return billing.turnOnly ?? [];
	return subtractTotals(billing.entries, baseline);
}

function scheduleAfterTurnRefresh(engine: EngineType, accountId: number): void {
	const key = `${engine}:${accountId}`;
	const existing = afterTurnTimers.get(key);
	if (existing) clearTimeout(existing);
	afterTurnTimers.set(key, setTimeout(() => {
		afterTurnTimers.delete(key);
		void usageService.refreshAccount(engine, accountId, { force: true });
	}, AFTER_TURN_DELAY_MS));
}

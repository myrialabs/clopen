/**
 * Rebuild the ledger for chats from before usage was tracked.
 *
 * Every assistant message ever saved carries the token usage of the model call
 * behind it, so past spend can be recovered — approximately:
 *
 *   - One call often produced several saved messages (Claude saves a message
 *     per content block; Codex and Grok Build stamped the turn's usage on every
 *     message of the turn), each repeating the same usage. Consecutive
 *     repeats within a chat are counted once — on real data this turns
 *     28,165 Claude rows into 13,195 calls.
 *   - Cost was never saved, so it is priced from the model list ('estimated').
 *   - Codex rows hold the last call of each turn, not the whole turn, so old
 *     Codex spend is a floor.
 *
 * Only messages older than `usage.backfill_cutoff` (set when the usage tables
 * were created) are read, so nothing live recording counts is counted twice.
 * Runs in the background in small batches, remembers where it stopped, and
 * resumes after a restart.
 */

import { getDatabase } from '$backend/database';
import { settingsQueries } from '$backend/database/queries';
import { ws } from '$backend/utils/ws';
import type { EngineType } from '$shared/types/unified';
import type { UsageBackfillStatus, UsageEntry } from '$shared/types/usage';
import { debug } from '$shared/utils/logger';
import { billingKindFor, describeUsageAccount, type UsageAccount } from './accounts';
import { recordEntries } from './ledger';
import { refreshModelPricesIfStale } from './pricing';

const PROGRESS_KEY = 'usage.backfill_progress';
const CUTOFF_KEY = 'usage.backfill_cutoff';
const SESSIONS_PER_BATCH = 10;
const PAUSE_BETWEEN_BATCHES_MS = 40;

/** Engines whose saved input count includes cached tokens (OpenAI convention). */
const INPUT_INCLUDES_CACHE = new Set<EngineType>(['copilot', 'qwen']);

interface Progress {
	state: UsageBackfillStatus['state'];
	/** rowid of the last chat session finished. */
	cursor: number;
	processed: number;
	total: number;
}

interface MessageRow {
	created_at: string;
	engine: EngineType | null;
	provider: string | null;
	model_id: string | null;
	model_name: string | null;
	account_id: number | null;
	account_name: string | null;
	engine_session: string | null;
	usage: string | null;
}

let running = false;

function readProgress(): Progress {
	try {
		const raw = settingsQueries.get(PROGRESS_KEY)?.value;
		if (raw) return JSON.parse(raw) as Progress;
	} catch {
		// start over
	}
	return { state: 'pending', cursor: 0, processed: 0, total: 0 };
}

function writeProgress(progress: Progress): void {
	settingsQueries.set(PROGRESS_KEY, JSON.stringify(progress));
}

export function getBackfillStatus(): UsageBackfillStatus {
	const { state, processed, total } = readProgress();
	return { state: running ? 'running' : state, processedSessions: processed, totalSessions: total };
}

function toEntry(engine: EngineType, row: MessageRow): UsageEntry | null {
	let usage: { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number };
	try {
		usage = JSON.parse(row.usage ?? 'null');
	} catch {
		return null;
	}
	if (!usage) return null;
	const cacheRead = usage.cacheReadInputTokens ?? 0;
	const cacheWrite = usage.cacheCreationInputTokens ?? 0;
	const input = usage.inputTokens ?? 0;
	return {
		// Claude Code sessions saved before model ids were stored carry only the
		// display name ("Claude Sonnet 5.5"), which normalizes to the id.
		model: row.model_id || row.model_name || 'unknown',
		inputTokens: INPUT_INCLUDES_CACHE.has(engine) ? Math.max(0, input - cacheRead - cacheWrite) : input,
		outputTokens: usage.outputTokens ?? 0,
		cacheReadTokens: cacheRead,
		cacheWriteTokens: cacheWrite,
		reasoningTokens: 0,
		requests: 1,
		costUsd: null,
	};
}

/** Rebuild one chat's spend. Returns the number of model calls recorded. */
export function backfillChatSession(chatSessionId: string, projectId: string | null, cutoff: string): number {
	const db = getDatabase();
	const rows = db.prepare(`
		SELECT created_at,
			json_extract(data, '$.engine.type')         AS engine,
			json_extract(data, '$.engine.provider')     AS provider,
			json_extract(data, '$.engine.model.id')     AS model_id,
			json_extract(data, '$.engine.model.name')   AS model_name,
			json_extract(data, '$.engine.account.id')   AS account_id,
			json_extract(data, '$.engine.account.name') AS account_name,
			json_extract(data, '$.sessionId')           AS engine_session,
			json_extract(data, '$.usage')               AS usage
		FROM messages
		WHERE session_id = ? AND created_at < ? AND json_extract(data, '$.type') = 'assistant'
		ORDER BY created_at, rowid
	`).all(chatSessionId, cutoff) as MessageRow[];

	let previousKey = '';
	let calls = 0;
	// Accounts repeat across a chat's messages; describe each once.
	const accounts = new Map<string, UsageAccount | null>();
	const describeAccount = (engine: EngineType, accountId: number): UsageAccount | null => {
		const cacheKey = `${engine}:${accountId}`;
		if (!accounts.has(cacheKey)) accounts.set(cacheKey, describeUsageAccount(engine, accountId));
		return accounts.get(cacheKey) ?? null;
	};
	const write = () => {
		// Idempotent: a chat cut short by a restart is rebuilt, not doubled.
		db.prepare(`DELETE FROM usage_records WHERE chat_session_id = ? AND origin = 'backfill'`).run(chatSessionId);
		for (const row of rows) {
			if (!row.usage || !row.engine) continue;
			const key = `${row.engine}|${row.model_id}|${row.engine_session}|${row.usage}`;
			if (key === previousKey) continue;
			previousKey = key;
			const entry = toEntry(row.engine, row);
			// Claude Code's own placeholder for an API error — no model call behind it.
			if (!entry || entry.model === '<synthetic>') continue;
			const accountId = row.account_id && row.account_id > 0 ? row.account_id : null;
			const account = accountId ? describeAccount(row.engine, accountId) : null;
			const recorded = recordEntries({
				engine: row.engine,
				provider: account?.provider ?? row.provider ?? '',
				accountId,
				accountName: row.account_name || null,
				projectId,
				chatSessionId,
				billingKind: account?.billingKind ?? billingKindFor(row.engine, null),
				origin: 'backfill',
				createdAt: row.created_at,
			}, [entry]);
			calls += recorded.rows;
		}
	};
	// One transaction per chat: thousands of rows in one commit, not one each.
	if (db.transaction) db.transaction(write)();
	else write();
	return calls;
}

/** Start (or resume) the backfill in the background. Safe to call more than once. */
export function startUsageBackfill(): void {
	if (running) return;
	const progress = readProgress();
	if (progress.state === 'done') return;
	const cutoff = settingsQueries.get(CUTOFF_KEY)?.value;
	if (!cutoff) return;

	running = true;
	void (async () => {
		try {
			// Prices first: a backfill without them would leave every row unpriced.
			await refreshModelPricesIfStale();
			const db = getDatabase();
			progress.total = (db.prepare(`SELECT COUNT(*) AS n FROM chat_sessions`).get() as { n: number }).n;
			progress.state = 'running';
			debug.log('usage', `Backfilling usage for ${progress.total - progress.processed} chats…`);

			for (;;) {
				const sessions = db.prepare(`
					SELECT rowid AS rid, id, project_id FROM chat_sessions WHERE rowid > ? ORDER BY rowid LIMIT ?
				`).all(progress.cursor, SESSIONS_PER_BATCH) as Array<{ rid: number; id: string; project_id: string | null }>;
				if (sessions.length === 0) break;

				for (const session of sessions) {
					try {
						backfillChatSession(session.id, session.project_id, cutoff);
					} catch (error) {
						debug.warn('usage', `Backfill skipped chat ${session.id}:`, error);
					}
					progress.cursor = session.rid;
					progress.processed++;
				}
				writeProgress(progress);
				ws.emit.global('usage:backfill-progress', { state: 'running', processedSessions: progress.processed, totalSessions: progress.total });
				await new Promise(resolve => setTimeout(resolve, PAUSE_BETWEEN_BATCHES_MS));
			}

			progress.state = 'done';
			writeProgress(progress);
			ws.emit.global('usage:backfill-progress', { state: 'done', processedSessions: progress.processed, totalSessions: progress.total });
			debug.log('usage', `Usage backfill finished (${progress.processed} chats)`);
		} catch (error) {
			debug.error('usage', 'Usage backfill stopped:', error);
		} finally {
			running = false;
		}
	})();
}

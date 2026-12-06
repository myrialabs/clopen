/**
 * Usage & quota WebSocket API.
 *
 * Spend (ledger) and provider quotas for Settings → Usage and the quota chip
 * in the chat header. All amounts are USD.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { usageService } from '$backend/usage/service';
import { getBreakdown, getRecords, getSummary } from '$backend/usage/ledger';
import { budgetStore } from '$backend/usage/budgets';
import { getBackfillStatus } from '$backend/usage/backfill';
import type { EngineType } from '$shared/types/unified';
import type {
	AccountQuota,
	UsageBudget,
	UsageBudgetStatus,
	UsageFilter,
	UsageGroupBy,
	UsageGroupRow,
	UsageRecord,
	UsageSummary,
	UsageTotals
} from '$shared/types/usage';

const filterSchema = {
	from: t.String(),
	to: t.String(),
	engine: t.Optional(t.Union([t.String(), t.Null()])),
	provider: t.Optional(t.Union([t.String(), t.Null()])),
	accountId: t.Optional(t.Union([t.Number(), t.Null()])),
	projectId: t.Optional(t.Union([t.String(), t.Null()])),
	chatSessionId: t.Optional(t.Union([t.String(), t.Null()])),
	/** Viewer's offset from UTC in minutes (+420 for UTC+7), for day buckets. */
	tzOffsetMinutes: t.Optional(t.Number()),
};

function toFilter(data: { from: string; to: string; engine?: string | null; provider?: string | null; accountId?: number | null; projectId?: string | null; chatSessionId?: string | null }): UsageFilter {
	return {
		from: data.from,
		to: data.to,
		engine: (data.engine as EngineType | null | undefined) ?? null,
		provider: data.provider ?? null,
		accountId: data.accountId ?? null,
		projectId: data.projectId ?? null,
		chatSessionId: data.chatSessionId ?? null,
	};
}

const scopeSchema = t.Union([t.Literal('global'), t.Literal('engine'), t.Literal('provider'), t.Literal('account')]);
const periodSchema = t.Union([t.Literal('daily'), t.Literal('weekly'), t.Literal('monthly')]);

export const usageRouter = createRouter()
	// ── Spend ──
	.http('usage:summary', {
		data: t.Object(filterSchema),
		response: t.Unsafe<UsageSummary>(t.Any())
	}, async ({ data }) => ({
		...getSummary(toFilter(data), data.tzOffsetMinutes ?? 0),
		backfill: getBackfillStatus(),
	}))

	.http('usage:breakdown', {
		data: t.Object({
			...filterSchema,
			groupBy: t.Union([
				t.Literal('engine'), t.Literal('provider'), t.Literal('model'), t.Literal('account'),
				t.Literal('project'), t.Literal('session'), t.Literal('day')
			]),
			limit: t.Optional(t.Number({ minimum: 1, maximum: 1000 })),
		}),
		response: t.Unsafe<UsageGroupRow[]>(t.Any())
	}, async ({ data }) => getBreakdown(toFilter(data), data.groupBy as UsageGroupBy, data.tzOffsetMinutes ?? 0, data.limit ?? 200))

	.http('usage:records', {
		data: t.Object({
			...filterSchema,
			limit: t.Optional(t.Number({ minimum: 1, maximum: 5000 })),
			offset: t.Optional(t.Number({ minimum: 0 })),
		}),
		response: t.Unsafe<UsageRecord[]>(t.Any())
	}, async ({ data }) => getRecords(toFilter(data), data.limit ?? 100, data.offset ?? 0))

	.http('usage:session-totals', {
		data: t.Object({ chatSessionId: t.String() }),
		response: t.Unsafe<UsageTotals>(t.Any())
	}, async ({ data }) => usageService.getSessionTotals(data.chatSessionId))

	// ── Quota ──
	.http('usage:quotas', {
		data: t.Object({
			/** Read stale accounts before answering instead of in the background. */
			wait: t.Optional(t.Boolean()),
			engine: t.Optional(t.String()),
		}),
		response: t.Unsafe<AccountQuota[]>(t.Any())
	}, async ({ data }) => usageService.getAccountQuotas({ wait: data.wait, engine: data.engine as EngineType | undefined }))

	.http('usage:quota-refresh', {
		data: t.Object({ engine: t.String(), accountId: t.Number() }),
		response: t.Unsafe<AccountQuota | null>(t.Any())
	}, async ({ data }) => usageService.refreshAccount(data.engine as EngineType, data.accountId, { force: true }))

	// ── Budgets ──
	.http('usage:budgets-list', {
		data: t.Object({}),
		response: t.Unsafe<UsageBudgetStatus[]>(t.Any())
	}, async () => budgetStore.statuses())

	.http('usage:budget-create', {
		data: t.Object({
			scope: scopeSchema,
			scopeValue: t.Union([t.String(), t.Null()]),
			period: periodSchema,
			limitUsd: t.Number({ exclusiveMinimum: 0 }),
		}),
		response: t.Unsafe<UsageBudget>(t.Any())
	}, async ({ data }) => budgetStore.create(data))

	.http('usage:budget-update', {
		data: t.Object({
			id: t.Number(),
			period: periodSchema,
			limitUsd: t.Number({ exclusiveMinimum: 0 }),
		}),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		budgetStore.update(data.id, { period: data.period, limitUsd: data.limitUsd });
		return { success: true };
	})

	.http('usage:budget-delete', {
		data: t.Object({ id: t.Number() }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data }) => {
		budgetStore.delete(data.id);
		return { success: true };
	})

	// ── Server → client ──

	/** An account's quota was read (or failed to be). */
	.emit('usage:quota-updated', t.Object({
		quota: t.Unsafe<AccountQuota>(t.Any())
	}))

	/** Engine accounts were added, removed, switched or signed in again. */
	.emit('usage:accounts-changed', t.Object({}))

	/** A turn's spend was recorded. */
	.emit('usage:recorded', t.Object({
		chatSessionId: t.Union([t.String(), t.Null()]),
		engine: t.String(),
		accountId: t.Union([t.Number(), t.Null()]),
		costUsd: t.Number()
	}))

	/** A budget crossed 80% or 100% in its current period. */
	.emit('usage:budget-alert', t.Object({
		budgetId: t.Number(),
		level: t.Number(),
		title: t.String(),
		message: t.String()
	}))

	/** The history backfill made progress (or finished). */
	.emit('usage:backfill-progress', t.Object({
		state: t.Union([t.Literal('pending'), t.Literal('running'), t.Literal('done')]),
		processedSessions: t.Number(),
		totalSessions: t.Number()
	}));

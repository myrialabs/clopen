/**
 * Storage Router — Settings → Storage.
 *
 * - storage:get         the last report, scan status, policy, actions, history
 * - storage:scan        start a scan (or join the running one); progress arrives
 *                       as `storage:scan-status`
 * - storage:estimate    what an action would free, for the confirm dialog
 * - storage:cleanup     run an action now
 * - storage:policy-save save the schedule
 * - storage:run-now     run the scheduled set now
 * - storage:disk        free space of the data disk (also pushed as
 *                       `storage:disk-status` whenever its level changes)
 * - storage:worktrees   a project's worktrees, with what holds each back
 * - storage:worktree-delete  delete one worktree, changes and all
 * - storage:project-chats    a project's largest chats
 *
 * Report and result payloads are typed in `$shared/types/storage` and sent as
 * `t.Any()`, like the other report-shaped endpoints.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { ws } from '$backend/utils/ws';
import type { CleanupActionId, StoragePolicy } from '$shared/types/storage';
import { worktreeQueries } from '$backend/database/queries';
import { CLEANUP_ACTIONS, activeWorktreeIds, estimateCleanup, runCleanup, runningCleanup } from '../../storage/actions';
import { largestChats } from '../../storage/chats';
import { checkDiskSpace, lastDiskStatus } from '../../storage/disk-watch';
import { activeChatIds } from '../../storage/purge';
import { refreshSessionIndex } from '../../storage/session-index';
import { deleteWorktreeFromStorage, listProjectWorktrees } from '../../storage/worktrees';
import { serializeWorktree } from '../worktrees/crud';
import { listCleanupRuns } from '../../storage/history';
import { getStoragePolicy, runScheduledCleanup, saveStoragePolicy } from '../../storage/policy';
import { getLastStorageReport, getStorageScanStatus, onStorageScan, scanStorage } from '../../storage/scanner';

const actionIds = CLEANUP_ACTIONS.map(action => t.Literal(action.id));
const cleanupRequest = t.Object({
	action: t.Union(actionIds),
	projectId: t.Optional(t.Union([t.String(), t.Null()])),
	olderThanDays: t.Optional(t.Number({ minimum: 0, maximum: 3650 })),
	sessionIds: t.Optional(t.Array(t.String({ minLength: 1 }), { maxItems: 500 }))
});

onStorageScan((status, report) => {
	ws.emit.global('storage:scan-status', { status, report });
});

function snapshot() {
	return {
		report: getLastStorageReport(),
		status: getStorageScanStatus(),
		policy: getStoragePolicy(),
		actions: CLEANUP_ACTIONS,
		history: listCleanupRuns(),
		running: runningCleanup()
	};
}

export const storageRouter = createRouter()
	.http('storage:get', {
		data: t.Object({}),
		response: t.Any()
	}, async () => snapshot())

	.http('storage:scan', {
		data: t.Object({}),
		response: t.Any()
	}, async () => {
		void scanStorage().catch(() => {});
		return getStorageScanStatus();
	})

	.http('storage:estimate', {
		data: cleanupRequest,
		response: t.Any()
	}, async ({ data }) => estimateCleanup({ ...data, action: data.action as CleanupActionId }))

	.http('storage:cleanup', {
		data: cleanupRequest,
		response: t.Any()
	}, async ({ data }) => {
		const result = await runCleanup({ ...data, action: data.action as CleanupActionId }, 'manual');
		ws.emit.global('storage:cleanup-finished', { result, history: listCleanupRuns() });
		// Fresh: a scan already running started before this cleanup.
		void scanStorage({ fresh: true }).catch(() => {});
		return result;
	})

	.http('storage:policy-save', {
		data: t.Object({ policy: t.Any() }),
		response: t.Any()
	}, async ({ data }) => saveStoragePolicy(data.policy as StoragePolicy))

	.http('storage:run-now', {
		data: t.Object({}),
		response: t.Any()
	}, async () => {
		void runScheduledCleanup({ manual: true }).then(() => {
			ws.emit.global('storage:cleanup-finished', { result: null, history: listCleanupRuns() });
		});
		return { started: true };
	})

	.http('storage:disk', {
		data: t.Object({}),
		response: t.Any()
	}, async () => (await checkDiskSpace()) ?? lastDiskStatus())

	.http('storage:worktrees', {
		data: t.Object({ projectId: t.String({ minLength: 1 }) }),
		response: t.Any()
	}, async ({ data }) => listProjectWorktrees(data.projectId, activeWorktreeIds()))

	.http('storage:worktree-delete', {
		data: t.Object({ id: t.String({ minLength: 1 }) }),
		response: t.Any()
	}, async ({ data }) => {
		if (runningCleanup()) throw new Error('A cleanup is running. Try again when it finishes.');
		const result = await deleteWorktreeFromStorage(data.id, activeWorktreeIds());
		ws.emit.project(result.projectId, 'worktrees:changed', {
			projectId: result.projectId,
			worktrees: worktreeQueries.getByProjectId(result.projectId).map(serializeWorktree)
		});
		void scanStorage({ fresh: true }).catch(() => {});
		return { freedBytes: result.freedBytes };
	})

	.http('storage:project-chats', {
		data: t.Object({ projectId: t.String({ minLength: 1 }), limit: t.Optional(t.Number({ minimum: 1, maximum: 200 })) }),
		response: t.Any()
	}, async ({ data }) => {
		await refreshSessionIndex();
		return largestChats(data.projectId, activeChatIds(), data.limit ?? 50);
	})

	.emit('storage:disk-status', t.Any())
	.emit('storage:scan-status', t.Object({
		status: t.Any(),
		report: t.Any()
	}))
	.emit('storage:cleanup-finished', t.Object({
		result: t.Any(),
		history: t.Any()
	}));

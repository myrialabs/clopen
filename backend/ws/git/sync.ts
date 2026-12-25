import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { ws } from '$backend/utils/ws';
import type { GitSyncScope } from '$shared/types/git-sync';
import { gitSyncService } from '$backend/git-sync/service';

const statusSchema = t.Object({
	scope: t.Union([t.Literal('root'), t.Literal('skills')]),
	configured: t.Boolean(),
	initialSync: t.Boolean(),
	needsImport: t.Boolean(),
	gitOperation: t.Union([t.String(), t.Null()]),
	remoteHasConfig: t.Boolean(),
	localHasConfig: t.Boolean(),
	remoteUrl: t.Union([t.String(), t.Null()]),
	branch: t.Union([t.String(), t.Null()]),
	pushPending: t.Boolean(),
	branches: t.Array(t.String()),
	remoteFiles: t.Array(t.String()),
	ahead: t.Number(),
	behind: t.Number(),
	changes: t.Array(t.Object({
		path: t.String(),
		status: t.String(),
		oldPath: t.Optional(t.String())
	})),
	hasUncommitted: t.Boolean(),
	outOfScopeChanges: t.Number(),
	lastCommitHash: t.Union([t.String(), t.Null()]),
	lastCommitMessage: t.Union([t.String(), t.Null()]),
	skippedSensitive: t.Number()
});

const actionResponse = t.Object({
	message: t.String(),
	status: statusSchema,
	backupDir: t.Optional(t.String())
});

export const gitSyncHandler = createRouter()
	.emit('git-sync:changed', t.Object({}))
	.http('git-sync:status', {
		data: t.Object({}),
		response: statusSchema
	}, ({ conn }) => gitSyncService.status(ws.getUserId(conn)))
	.http('git-sync:refresh', {
		data: t.Object({}),
		response: statusSchema
	}, ({ conn }) => gitSyncService.refresh(ws.getUserId(conn)))
	.http('git-sync:switch-scope', {
		data: t.Object({
			scope: t.Union([t.Literal('root'), t.Literal('skills')]),
			remoteUrl: t.Optional(t.String({ maxLength: 8192 }))
		}),
		response: statusSchema
	}, ({ data, conn }) => gitSyncService.switchScope(ws.getUserId(conn), data.scope as GitSyncScope, data.remoteUrl ?? ''))
	.http('git-sync:connect', {
		data: t.Object({ remoteUrl: t.String({ minLength: 1, maxLength: 8192 }), branch: t.String({ minLength: 1, maxLength: 200 }) }),
		response: statusSchema
	}, ({ data, conn }) => gitSyncService.configure(ws.getUserId(conn), data.remoteUrl, data.branch))
	.http('git-sync:publish-device', {
		data: t.Object({}),
		response: actionResponse
	}, ({ conn }) => gitSyncService.publishThisDevice(ws.getUserId(conn)))
	.http('git-sync:pull', {
		data: t.Object({}),
		response: actionResponse
	}, ({ conn }) => gitSyncService.pull(ws.getUserId(conn)))
	.http('git-sync:sync-both', {
		data: t.Object({ message: t.String({ maxLength: 500 }), expectedChanges: t.Number() }),
		response: actionResponse
	}, ({ data, conn }) => gitSyncService.syncBothWays(ws.getUserId(conn), data.message, data.expectedChanges))
	.http('git-sync:push', {
		data: t.Object({}),
		response: actionResponse
	}, ({ conn }) => gitSyncService.push(ws.getUserId(conn)))
	.http('git-sync:commit', {
		data: t.Object({ message: t.String({ minLength: 1, maxLength: 500 }), push: t.Boolean() }),
		response: actionResponse
	}, ({ data, conn }) => gitSyncService.commit(ws.getUserId(conn), data.message, data.push))
	.http('git-sync:discard-local', {
		data: t.Object({}),
		response: actionResponse
	}, ({ conn }) => gitSyncService.discardLocalChanges(ws.getUserId(conn)))
	.http('git-sync:switch-branch', {
		data: t.Object({ branch: t.String({ minLength: 1, maxLength: 200 }) }),
		response: actionResponse
	}, ({ data, conn }) => gitSyncService.switchBranch(ws.getUserId(conn), data.branch))
	.http('git-sync:apply-resolved', {
		data: t.Object({}),
		response: actionResponse
	}, ({ conn }) => gitSyncService.applyResolvedConfig(ws.getUserId(conn)));

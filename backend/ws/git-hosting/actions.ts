/**
 * Acting on an item, and reading what CI and the diff say about it.
 *
 *   git-hosting:open-in-worktree  item → worktree + branch + session + first prompt
 *   git-hosting:checks            CI runs for a branch
 *   git-hosting:check-logs        a failing run's logs, composed into a chat prompt
 *   git-hosting:pr-commits / commit-detail / pr-files / file-content   the diff
 *
 * Both return TEXT for the client to send rather than sending it themselves.
 * The chat pipeline is driven from the browser — it owns which session is
 * active, the streaming state and the optimistic message — and a second, silent
 * path that injects messages from the backend would race with all three.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { gitService } from '$backend/git/git-service';
import { buildCheckLogPrompt, itemService, openInWorktree } from '$backend/git-hosting';
import { serializeWorktree } from '../worktrees/crud';
import { worktreeQueries } from '$backend/database/queries';
import { ws } from '$backend/utils/ws';
import type { EngineType } from '$shared/types/unified';
import { resolveHostingProject } from './context';
import { announceHostingChanged } from './events';
import {
	CHECK_RUN_SCHEMA,
	COMMIT_DETAIL_SCHEMA,
	COMMIT_SCHEMA,
	FILE_CHANGE_SCHEMA,
	KIND_SCHEMA
} from './schemas';
import { debug } from '$shared/utils/logger';

const ENGINE_SCHEMA = t.Union([
	t.Literal('claude-code'),
	t.Literal('opencode'),
	t.Literal('copilot'),
	t.Literal('codex'),
	t.Literal('qwen'),
	t.Literal('pi'),
	t.Literal('cline'),
	t.Literal('grok-build')
]);

/** The branch the caller is looking at, when it did not name one. */
async function currentBranchOf(root: string): Promise<string> {
	const branches = await gitService.getBranches(root);
	if (!branches.current || branches.detached) {
		throw new Error('This workspace is not on a branch');
	}
	return branches.current;
}

export const itemActionsHandler = createRouter()
	.http('git-hosting:open-in-worktree', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			kind: KIND_SCHEMA,
			id: t.String({ minLength: 1 }),
			engine: ENGINE_SCHEMA
		}),
		response: t.Object({
			worktreeId: t.String(),
			worktreeName: t.String(),
			sessionId: t.String(),
			branch: t.String(),
			prompt: t.String(),
			transitionedTo: t.Union([t.String(), t.Null()]),
			transitionError: t.Union([t.String(), t.Null()]),
			needsSetup: t.Boolean()
		})
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		const userId = ws.getUserId(conn);

		const result = await openInWorktree({
			projectId,
			kind: data.kind,
			itemId: data.id,
			engine: data.engine as EngineType,
			userId
		});

		// The worktree list and the session list both just changed for everyone in
		// the project, and the person who clicked is about to switch into both.
		ws.emit.project(projectId, 'worktrees:changed', {
			projectId,
			worktrees: worktreeQueries.getByProjectId(projectId).map(serializeWorktree)
		});
		announceHostingChanged(projectId);

		debug.log('git-hosting', `Opened ${data.kind} ${data.id} in worktree ${result.worktreeId}`);
		return result;
	})

	.http('git-hosting:checks', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			branch: t.Optional(t.String())
		}),
		response: t.Object({
			branch: t.String(),
			runs: t.Array(CHECK_RUN_SCHEMA)
		})
	}, async ({ data, conn }) => {
		const { projectId, root } = resolveHostingProject(conn, data.projectId);

		const branch = data.branch?.trim() || (await currentBranchOf(root));
		return { branch, runs: await itemService.listRuns(projectId, branch) };
	})

	.http('git-hosting:check-logs', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			runId: t.String({ minLength: 1 }),
			branch: t.String({ minLength: 1 }),
			runUrl: t.String()
		}),
		response: t.Object({
			runName: t.String(),
			/** The logs themselves, so they can be READ here rather than only sent. */
			text: t.String(),
			prompt: t.String(),
			truncated: t.Boolean()
		})
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		const bundle = await itemService.fetchRunLogs(projectId, data.runId);
		const { repo } = await itemService.require(projectId).catch(() => ({ repo: null }));

		return {
			runName: bundle.runName,
			text: bundle.text,
			prompt: buildCheckLogPrompt(bundle, {
				locator: repo?.home.locator ?? 'this repository',
				branch: data.branch,
				runUrl: data.runUrl
			}),
			truncated: bundle.truncated
		};
	})

	.http('git-hosting:pr-commits', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			id: t.String({ minLength: 1 })
		}),
		response: t.Array(COMMIT_SCHEMA)
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		return itemService.listCommits(projectId, data.id);
	})

	/**
	 * One commit, opened.
	 *
	 * Separate from `pr-commits` because it costs a request per commit and the
	 * list is read far more often than any single commit is opened.
	 */
	.http('git-hosting:commit-detail', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			sha: t.String({ minLength: 1, maxLength: 100 })
		}),
		response: COMMIT_DETAIL_SCHEMA
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		return itemService.commitDetail(projectId, data.sha);
	})

	.http('git-hosting:file-content', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			path: t.String({ minLength: 1, maxLength: 1000 }),
			ref: t.String({ minLength: 1, maxLength: 250 }),
			/** Preferred address: it survives forks, deletions and gone branches. */
			blobSha: t.Optional(t.String({ maxLength: 100 }))
		}),
		response: t.Object({ content: t.String(), truncated: t.Boolean() })
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		return itemService.fetchFileContent(
			projectId,
			data.path,
			data.ref,
			data.blobSha
		);
	})

	.http('git-hosting:pr-files', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			id: t.String({ minLength: 1 })
		}),
		response: t.Array(FILE_CHANGE_SCHEMA)
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		return itemService.listFiles(projectId, data.id);
	});

/**
 * Git Status Handler
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { gitService } from '../../git/git-service';
import { joinParentRepo } from '../../git/embedded-repo';
import { gitRepoContext, withRepoLock } from './repo-context';
import { requireProjectWorkspace } from '../access';

export const statusHandler = createRouter()
	.http('git:status', {
		data: t.Object({
			projectId: t.String()
		}),
		response: t.Object({
			isRepo: t.Boolean(),
			staged: t.Array(t.Object({
				path: t.String(),
				indexStatus: t.String(),
				workingStatus: t.String(),
				oldPath: t.Optional(t.String())
			})),
			unstaged: t.Array(t.Object({
				path: t.String(),
				indexStatus: t.String(),
				workingStatus: t.String(),
				oldPath: t.Optional(t.String())
			})),
			untracked: t.Array(t.Object({
				path: t.String(),
				indexStatus: t.String(),
				workingStatus: t.String(),
				oldPath: t.Optional(t.String())
			})),
			conflicted: t.Array(t.Object({
				path: t.String(),
				indexStatus: t.String(),
				workingStatus: t.String(),
				oldPath: t.Optional(t.String())
			}))
		})
	}, async ({ data, conn }) => {
		const { root } = requireProjectWorkspace(conn, data.projectId);

		const isRepo = await gitService.isRepo(root);
		if (!isRepo) {
			return {
				isRepo: false,
				staged: [],
				unstaged: [],
				untracked: [],
				conflicted: []
			};
		}

		const status = await gitService.getProjectStatus(root);
		return { isRepo: true, ...status };
	})

	.http('git:init', {
		data: t.Object({
			projectId: t.String(),
			defaultBranch: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId);
		await withRepoLock(ctx, { category: 'configure', label: 'Initialize repository' }, () =>
			gitService.init(ctx.root, data.defaultBranch)
		);
		return { ok: true };
	})

	// Make an embedded repository without commits an ordinary folder again.
	.http('git:join-parent-repo', {
		data: t.Object({
			projectId: t.String(),
			repoPath: t.String({ minLength: 1 })
		}),
		response: t.Object({ backupPath: t.String() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const backupPath = await withRepoLock(ctx, { category: 'configure', label: 'Make part of the project' }, () =>
			joinParentRepo(ctx.root, ctx.cwd)
		);
		return { backupPath };
	})

	.http('git:is-repo', {
		data: t.Object({
			projectId: t.String()
		}),
		response: t.Object({
			isRepo: t.Boolean(),
			root: t.Optional(t.String())
		})
	}, async ({ data, conn }) => {
		const { root } = requireProjectWorkspace(conn, data.projectId);

		const isRepo = await gitService.isRepo(root);
		const repoRoot = isRepo ? await gitService.getRoot(root) : undefined;
		return { isRepo, root: repoRoot ?? undefined };
	});

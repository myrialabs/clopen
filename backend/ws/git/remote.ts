/**
 * Git Remote Handler
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { gitService } from '../../git/git-service';
import { requireProjectWorkspace } from '../access';
import { identityEnvFor, identityEnvForRemote } from './identity-context';
import { gitRepoContext, resolveRepoCwd, withRepoLock } from './repo-context';

const PUSH_LABELS = {
	'with-tags': 'Push with tags',
	'all-tags': 'Push all tags',
	'force-lease': 'Force push (lease)',
	force: 'Force push'
} as const;

export const remoteHandler = createRouter()
	.http('git:remotes', {
		data: t.Object({
			projectId: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Array(t.Object({
			name: t.String(),
			fetchUrl: t.String(),
			pushUrl: t.String()
		}))
	}, async ({ data, conn }) => {
		const { root } = requireProjectWorkspace(conn, data.projectId);
		const cwd = resolveRepoCwd(root, data.repoPath);
		return await gitService.getRemotes(cwd);
	})

	.http('git:fetch', {
		data: t.Object({
			projectId: t.String(),
			remote: t.Optional(t.String()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			message: t.String()
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'fetch', label: 'Fetch', target: data.remote }, async () => {
			const message = await gitService.fetch(
				cwd,
				data.remote,
				await identityEnvForRemote(data.projectId, cwd, data.remote)
			);
			return { message };
		});
	})

	.http('git:pull', {
		data: t.Object({
			projectId: t.String(),
			remote: t.Optional(t.String()),
			branch: t.Optional(t.String()),
			/** Legacy flag, same as `mode: 'rebase'`. */
			rebase: t.Optional(t.Boolean()),
			mode: t.Optional(t.Union([
				t.Literal('default'),
				t.Literal('merge'),
				t.Literal('rebase'),
				t.Literal('ff-only')
			])),
			/** Stash local changes around the pull. */
			autostash: t.Optional(t.Boolean()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			success: t.Boolean(),
			message: t.String(),
			reason: t.Optional(t.Union([t.Literal('diverged'), t.Literal('conflict'), t.Literal('local-changes')])),
			ahead: t.Optional(t.Number()),
			behind: t.Optional(t.Number()),
			pulledCount: t.Optional(t.Number())
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const mode = data.mode ?? (data.rebase ? 'rebase' : 'default');
		const label = mode === 'rebase' ? 'Pull (rebase)' : mode === 'ff-only' ? 'Pull (fast-forward)' : mode === 'merge' ? 'Pull (merge)' : 'Pull';
		return withRepoLock(ctx, { category: 'pull', label, target: data.branch }, async () =>
			gitService.pull(
				ctx.cwd,
				data.remote,
				data.branch,
				mode,
				data.autostash ?? false,
				await identityEnvForRemote(data.projectId, ctx.cwd, data.remote)
			)
		);
	})

	// Fast-forward a branch that is not checked out.
	.http('git:update-branch', {
		data: t.Object({
			projectId: t.String(),
			branch: t.String({ minLength: 1 }),
			remote: t.Optional(t.String()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			source: t.String(),
			updated: t.Number(),
			ahead: t.Number(),
			behind: t.Number()
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		return withRepoLock(ctx, { category: 'pull', label: 'Update from remote', target: data.branch }, async () =>
			gitService.updateBranch(
				ctx.cwd,
				data.branch,
				data.remote,
				await identityEnvForRemote(data.projectId, ctx.cwd, data.remote)
			)
		);
	})

	// What a force pull would throw away — fetched fresh, for the confirmation.
	.http('git:force-pull-preview', {
		data: t.Object({
			projectId: t.String(),
			remote: t.Optional(t.String()),
			branch: t.Optional(t.String()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			target: t.String(),
			localCommits: t.Number(),
			incomingCommits: t.Number(),
			changedFiles: t.Number(),
			collidingUntracked: t.Array(t.String())
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		return withRepoLock(ctx, { category: 'fetch', label: 'Fetch', target: data.branch }, async () =>
			gitService.forcePullPreview(
				ctx.cwd,
				data.remote,
				data.branch,
				await identityEnvForRemote(data.projectId, ctx.cwd, data.remote)
			)
		);
	})

	.http('git:force-pull', {
		data: t.Object({
			projectId: t.String(),
			remote: t.Optional(t.String()),
			branch: t.Optional(t.String()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			previousHead: t.String(),
			newHead: t.String(),
			discardedCommits: t.Number(),
			stashMessage: t.Optional(t.String())
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		return withRepoLock(ctx, { category: 'pull', label: 'Force pull', target: data.branch }, async () =>
			gitService.forcePull(
				ctx.cwd,
				data.remote,
				data.branch,
				await identityEnvForRemote(data.projectId, ctx.cwd, data.remote)
			)
		);
	})

	.http('git:push-advanced', {
		data: t.Object({
			projectId: t.String(),
			mode: t.Union([
				t.Literal('with-tags'),
				t.Literal('all-tags'),
				t.Literal('force-lease'),
				t.Literal('force')
			]),
			remote: t.Optional(t.String()),
			branch: t.Optional(t.String()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			success: t.Boolean(),
			message: t.String()
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'push', label: PUSH_LABELS[data.mode], target: data.branch }, async () => {
			return await gitService.pushAdvanced(
				cwd,
				data.mode,
				data.remote,
				data.branch,
				await identityEnvForRemote(data.projectId, cwd, data.remote)
			);
		});
	})

	.http('git:fetch-all', {
		data: t.Object({
			projectId: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			message: t.String()
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'fetch', label: 'Fetch all' }, async () => {
			const message = await gitService.fetchAll(
				cwd,
				await identityEnvForRemote(data.projectId, cwd)
			);
			return { message };
		});
	})

	.http('git:push', {
		data: t.Object({
			projectId: t.String(),
			remote: t.Optional(t.String()),
			branch: t.Optional(t.String()),
			force: t.Optional(t.Boolean()),
			/**
			 * Follow the branch's own upstream instead of `remote`. Default true —
			 * only set false for a deliberate "push this somewhere else" action.
			 */
			useUpstream: t.Optional(t.Boolean()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			success: t.Boolean(),
			message: t.String()
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'push', label: data.force ? 'Force push (lease)' : 'Push', target: data.branch }, async () => {
			return await gitService.push(
				cwd,
				data.remote,
				data.branch,
				data.force,
				{ useUpstream: data.useUpstream ?? true },
				await identityEnvForRemote(data.projectId, cwd, data.remote)
			);
		});
	})

	/** Where a push would actually land — drives the Push button's label. */
	.http('git:push-target', {
		data: t.Object({
			projectId: t.String(),
			branch: t.Optional(t.String()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			remote: t.String(),
			remoteBranch: t.String(),
			hasUpstream: t.Boolean(),
			isUrl: t.Boolean(),
			branch: t.String()
		})
	}, async ({ data, conn }) => {
		const { root } = requireProjectWorkspace(conn, data.projectId);
		const cwd = resolveRepoCwd(root, data.repoPath);
		return await gitService.getPushTarget(cwd, data.branch);
	})

	.http('git:set-upstream', {
		data: t.Object({
			projectId: t.String(),
			branch: t.String({ minLength: 1 }),
			remote: t.String({ minLength: 1 }),
			remoteBranch: t.Optional(t.String()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'configure', label: 'Set upstream', target: data.branch }, async () => {
			await gitService.setUpstream(cwd, data.branch, data.remote, data.remoteBranch);
			return { ok: true };
		});
	})

	.http('git:unset-upstream', {
		data: t.Object({
			projectId: t.String(),
			branch: t.String({ minLength: 1 }),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'configure', label: 'Clear upstream', target: data.branch }, async () => {
			await gitService.unsetUpstream(cwd, data.branch);
			return { ok: true };
		});
	})

	.http('git:add-remote', {
		data: t.Object({
			projectId: t.String(),
			name: t.String(),
			url: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'configure', label: 'Add remote', target: data.name }, async () => {
			await gitService.addRemote(cwd, data.name, data.url);
			return { ok: true };
		});
	})

	.http('git:set-remote-url', {
		data: t.Object({
			projectId: t.String(),
			name: t.String(),
			url: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'configure', label: 'Edit remote', target: data.name }, async () => {
			await gitService.setRemoteUrl(cwd, data.name, data.url);
			return { ok: true };
		});
	})

	.http('git:rename-remote', {
		data: t.Object({
			projectId: t.String(),
			oldName: t.String(),
			newName: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'configure', label: 'Rename remote', target: data.oldName }, async () => {
			await gitService.renameRemote(cwd, data.oldName, data.newName);
			return { ok: true };
		});
	})

	.http('git:edit-remote', {
		data: t.Object({
			projectId: t.String(),
			oldName: t.String(),
			newName: t.String(),
			newUrl: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'configure', label: 'Edit remote', target: data.oldName }, async () => {
			if (data.oldName !== data.newName) {
				await gitService.renameRemote(cwd, data.oldName, data.newName);
			}
			await gitService.setRemoteUrl(cwd, data.newName, data.newUrl);
			return { ok: true };
		});
	})

	.http('git:remove-remote', {
		data: t.Object({
			projectId: t.String(),
			name: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'configure', label: 'Remove remote', target: data.name }, async () => {
			await gitService.removeRemote(cwd, data.name);
			return { ok: true };
		});
	})

	.http('git:delete-remote-branch', {
		data: t.Object({
			projectId: t.String(),
			remote: t.String(),
			branch: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'branch', cls: 'network', label: 'Delete remote branch', target: `${data.remote}/${data.branch}` }, async () => {
			await gitService.deleteRemoteBranch(
				cwd,
				data.remote,
				data.branch,
				await identityEnvForRemote(data.projectId, cwd, data.remote)
			);
			return { ok: true };
		});
	})

	.http('git:delete-remote-branches', {
		data: t.Object({
			projectId: t.String(),
			branches: t.Array(t.Object({ remote: t.String({ minLength: 1 }), branch: t.String({ minLength: 1 }) }), { minItems: 1 }),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			results: t.Array(t.Object({
				remote: t.String(),
				branch: t.String(),
				deleted: t.Boolean(),
				error: t.Optional(t.String())
			}))
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		return withRepoLock(ctx, {
			category: 'branch',
			cls: 'network',
			label: 'Delete remote branches'
		}, async () => ({
			results: await gitService.deleteRemoteBranches(
				ctx.cwd,
				data.branches,
				remote => identityEnvForRemote(data.projectId, ctx.cwd, remote)
			)
		}));
	})

	.http('git:delete-branches-with-upstream', {
		data: t.Object({
			projectId: t.String(),
			branches: t.Array(t.Object({ name: t.String({ minLength: 1 }), deleteUpstream: t.Boolean() }), { minItems: 1 }),
			force: t.Optional(t.Boolean()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			results: t.Array(t.Object({
				name: t.String(),
				localDeleted: t.Boolean(),
				remoteDeleted: t.Boolean(),
				upstream: t.Union([t.Object({ remote: t.String(), branch: t.String() }), t.Null()]),
				error: t.Optional(t.String())
			}))
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		return withRepoLock(ctx, {
			category: 'branch',
			cls: 'network',
			label: 'Delete branches with upstream'
		}, async () => {
			const results = [];
			const seen = new Set<string>();
			for (const branch of data.branches) {
				if (seen.has(branch.name)) continue;
				seen.add(branch.name);
				results.push({
					name: branch.name,
					...await gitService.deleteBranchWithUpstream(
						ctx.cwd,
						branch.name,
						data.force,
						branch.deleteUpstream,
						remote => identityEnvForRemote(data.projectId, ctx.cwd, remote)
					)
				});
			}
			return { results };
		});
	})

	.http('git:stash-list', {
		data: t.Object({
			projectId: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Array(t.Object({
			index: t.Number(),
			message: t.String(),
			date: t.String()
		}))
	}, async ({ data, conn }) => {
		const { root } = requireProjectWorkspace(conn, data.projectId);
		const cwd = resolveRepoCwd(root, data.repoPath);
		return await gitService.stashList(cwd);
	})

	.http('git:stash-save', {
		data: t.Object({
			projectId: t.String(),
			message: t.Optional(t.String()),
			staged: t.Optional(t.Boolean()),
			/** Stash untracked files too (`--include-untracked`). */
			includeUntracked: t.Optional(t.Boolean()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'stash', label: 'Stash' }, async () => {
			await gitService.stashSave(
				cwd,
				data.message,
				data.staged,
				identityEnvFor(data.projectId),
				data.includeUntracked
			);
			return { ok: true };
		});
	})

	.http('git:stash-pop', {
		data: t.Object({
			projectId: t.String(),
			index: t.Optional(t.Number()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			success: t.Boolean(),
			hasConflicts: t.Boolean(),
			message: t.String()
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'stash', label: 'Pop stash' }, async () => {
			return await gitService.stashPop(cwd, data.index);
		});
	})

	.http('git:stash-apply', {
		data: t.Object({
			projectId: t.String(),
			index: t.Optional(t.Number()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			success: t.Boolean(),
			hasConflicts: t.Boolean(),
			message: t.String()
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'stash', label: 'Apply stash' }, async () => {
			return await gitService.stashApply(cwd, data.index);
		});
	})

	.http('git:stash-drop', {
		data: t.Object({
			projectId: t.String(),
			index: t.Optional(t.Number()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'stash', label: 'Drop stash' }, async () => {
			await gitService.stashDrop(cwd, data.index);
			return { ok: true };
		});
	})

	.http('git:stash-diff', {
		data: t.Object({
			projectId: t.String(),
			index: t.Optional(t.Number()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Array(t.Object({
			oldPath: t.String(),
			newPath: t.String(),
			status: t.String(),
			hunks: t.Array(t.Object({
				oldStart: t.Number(),
				oldLines: t.Number(),
				newStart: t.Number(),
				newLines: t.Number(),
				header: t.String(),
				lines: t.Array(t.Object({
					type: t.Union([t.Literal('add'), t.Literal('delete'), t.Literal('context'), t.Literal('header')]),
					content: t.String(),
					oldLineNumber: t.Optional(t.Number()),
					newLineNumber: t.Optional(t.Number())
				}))
			})),
			isBinary: t.Boolean()
		}))
	}, async ({ data, conn }) => {
		const { root } = requireProjectWorkspace(conn, data.projectId);
		const cwd = resolveRepoCwd(root, data.repoPath);
		return await gitService.stashDiff(cwd, data.index);
	})

	.http('git:tags', {
		data: t.Object({
			projectId: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Array(t.Object({
			name: t.String(),
			hash: t.String(),
			message: t.String(),
			date: t.String(),
			isAnnotated: t.Boolean()
		}))
	}, async ({ data, conn }) => {
		const { root } = requireProjectWorkspace(conn, data.projectId);
		const cwd = resolveRepoCwd(root, data.repoPath);
		return await gitService.getTags(cwd);
	})

	.http('git:create-tag', {
		data: t.Object({
			projectId: t.String(),
			name: t.String({ minLength: 1 }),
			message: t.Optional(t.String()),
			commitHash: t.Optional(t.String()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'tag', label: 'Create tag', target: data.name }, async () => {
			await gitService.createTag(
				cwd,
				data.name,
				data.message,
				data.commitHash,
				identityEnvFor(data.projectId)
			);
			return { ok: true };
		});
	})

	.http('git:delete-tag', {
		data: t.Object({
			projectId: t.String(),
			name: t.String(),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'tag', label: 'Delete tag', target: data.name }, async () => {
			await gitService.deleteTag(cwd, data.name);
			return { ok: true };
		});
	})

	.http('git:push-tag', {
		data: t.Object({
			projectId: t.String(),
			name: t.String(),
			remote: t.Optional(t.String()),
			repoPath: t.Optional(t.String())
		}),
		response: t.Object({
			success: t.Boolean(),
			message: t.String()
		})
	}, async ({ data, conn }) => {
		const ctx = gitRepoContext(conn, data.projectId, data.repoPath);
		const { cwd } = ctx;
		return withRepoLock(ctx, { category: 'tag', label: 'Push tag', target: data.name }, async () => {
			return await gitService.pushTag(
				cwd,
				data.name,
				data.remote,
				await identityEnvForRemote(data.projectId, cwd, data.remote)
			);
		});
	});

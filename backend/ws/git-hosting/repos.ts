/**
 * Git hosting routes about the repository and the account behind it.
 *
 *   git-hosting:context          remotes, accounts and the settled repository (home, push, pin)
 *   git-hosting:pin-repo         choose the account and/or repository by hand, or clear it
 *   git-hosting:set-behaviour    what opening an item does: branch template, transitions
 *   git-hosting:viewer           who an account is, and which scopes it lacks
 *   git-hosting:owners           where a repository can be created
 *   git-hosting:repos            repositories to pick from, for Add Remote and the pin
 *   git-hosting:templates        .gitignore and license choices for Publish
 *   git-hosting:publish          create the repository, add the remote, push
 *   git-hosting:fork             fork the remote's repository and push there
 *   git-hosting:can-push         whether a push refusal is a permission problem
 *   git-hosting:commit-statuses  CI roll-up per commit, for the history list
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { debug } from '$shared/utils/logger';
import { forgetRepoContext, hostAccountById, loadGitHostingContext, repoService, saveBehaviour, savePin } from '$backend/git-hosting';
import { isValidLocator } from '$backend/git-hosting/urls';
import { gitRepoContext, withRepoLock } from '../git/repo-context';
import { requireProjectWorkspace } from '../access';
import { resolveHostingProject } from './context';
import { announceHostingChanged } from './events';
import { BEHAVIOUR_SCHEMA, GIT_HOSTING_CONTEXT_SCHEMA, HOSTED_REPO_SCHEMA } from './schemas';

const OPTION_SCHEMA = t.Object({ key: t.String(), name: t.String() });

export const repoHandler = createRouter()
	.http('git-hosting:context', {
		data: t.Object({ projectId: t.String(), fresh: t.Optional(t.Boolean()) }),
		response: GIT_HOSTING_CONTEXT_SCHEMA
	}, async ({ data, conn }) => {
		const { project } = requireProjectWorkspace(conn, data.projectId);
		// The project's main tree: its worktrees share its remotes, and the
		// answer must not change with the tree someone happens to be viewing.
		return loadGitHostingContext(project.id, project.path, { fresh: data.fresh === true });
	})

	.http('git-hosting:pin-repo', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			/** Both null: follow the remotes again. */
			accountId: t.Union([t.String({ minLength: 1 }), t.Null()]),
			locator: t.Union([t.String({ minLength: 1, maxLength: 200 }), t.Null()])
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		const locator = data.locator?.trim() || null;
		if (locator && !isValidLocator(locator)) {
			throw new Error('Name the repository as owner/name — or group/subgroup/name on GitLab');
		}
		if (data.accountId) {
			const ref = hostAccountById(data.accountId);
			if (!ref) throw new Error('That account is not connected or is switched off');
			if (ref.account.project_id && ref.account.project_id !== projectId) throw new Error('That account belongs to another project');
		}
		savePin(projectId, data.accountId || locator ? { accountId: data.accountId, locator } : null);
		forgetRepoContext(projectId);
		debug.log('git-hosting', `Project ${projectId} pinned to ${data.locator ?? '(its remote)'} via ${data.accountId ?? '(the matched account)'}`);
		announceHostingChanged(projectId);
		return { ok: true };
	})

	.http('git-hosting:set-behaviour', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			behaviour: BEHAVIOUR_SCHEMA
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		saveBehaviour(projectId, data.behaviour);
		forgetRepoContext(projectId);
		announceHostingChanged(projectId);
		return { ok: true };
	})

	.http('git-hosting:viewer', {
		data: t.Object({ accountId: t.String({ minLength: 1 }) }),
		response: t.Object({
			login: t.String(),
			name: t.Union([t.String(), t.Null()]),
			avatarUrl: t.Union([t.String(), t.Null()]),
			scopes: t.Union([t.Array(t.String()), t.Null()]),
			missingScopes: t.Array(t.String())
		})
	}, async ({ data }) => repoService.viewer(data.accountId))

	.http('git-hosting:owners', {
		data: t.Object({ projectId: t.String(), accountId: t.String({ minLength: 1 }) }),
		response: t.Array(t.Object({
			login: t.String(),
			kind: t.Union([t.Literal('user'), t.Literal('org')]),
			name: t.Union([t.String(), t.Null()]),
			avatarUrl: t.Union([t.String(), t.Null()])
		}))
	}, async ({ data, conn }) => {
		const { project } = requireProjectWorkspace(conn, data.projectId);
		return repoService.owners(data.accountId, project.id);
	})

	.http('git-hosting:repos', {
		data: t.Object({
			projectId: t.String(),
			accountId: t.String({ minLength: 1 }),
			search: t.Optional(t.String({ maxLength: 200 })),
			owner: t.Optional(t.String({ maxLength: 200 })),
			page: t.Optional(t.Number({ minimum: 1, maximum: 100 }))
		}),
		response: t.Object({ repos: t.Array(HOSTED_REPO_SCHEMA), hasMore: t.Boolean() })
	}, async ({ data, conn }) => {
		const { project } = requireProjectWorkspace(conn, data.projectId);
		return repoService.repos(data.accountId, project.id, {
			search: data.search,
			owner: data.owner,
			page: data.page ?? 1
		});
	})

	.http('git-hosting:templates', {
		data: t.Object({ projectId: t.String(), accountId: t.String({ minLength: 1 }) }),
		response: t.Object({
			gitignore: t.Array(OPTION_SCHEMA),
			licenses: t.Array(OPTION_SCHEMA),
			suggestedGitignore: t.Union([t.String(), t.Null()]),
			existing: t.Object({ gitignore: t.Boolean(), license: t.Boolean(), readme: t.Boolean() }),
			needsFirstCommit: t.Boolean(),
			pendingFiles: t.Number()
		})
	}, async ({ data, conn }) => {
		const { project, root } = requireProjectWorkspace(conn, data.projectId);
		return repoService.templates(data.accountId, project.id, root);
	})

	.http('git-hosting:publish', {
		data: t.Object({
			projectId: t.String(),
			accountId: t.String({ minLength: 1 }),
			owner: t.String({ minLength: 1 }),
			name: t.String({ minLength: 1, maxLength: 100 }),
			description: t.String({ maxLength: 350 }),
			isPrivate: t.Boolean(),
			remoteName: t.String({ maxLength: 64 }),
			gitignore: t.Union([t.String(), t.Null()]),
			license: t.Union([t.String(), t.Null()]),
			readme: t.Boolean(),
			createFirstCommit: t.Boolean(),
			protocol: t.Union([t.Literal('https'), t.Literal('ssh')])
		}),
		response: t.Object({
			repo: HOSTED_REPO_SCHEMA,
			remoteName: t.String(),
			pushed: t.Boolean(),
			pushMessage: t.Union([t.String(), t.Null()]),
			skippedRepos: t.Array(t.String())
		})
	}, async ({ data, conn }) => {
		debug.log('path', `git-hosting:publish ${data.owner}/${data.name}`);
		const ctx = gitRepoContext(conn, data.projectId);
		return withRepoLock(ctx, { category: 'push', label: 'Publish', target: data.name }, () =>
			repoService.publish(ctx.projectId, ctx.root, data));
	})

	.http('git-hosting:fork', {
		data: t.Object({
			projectId: t.String(),
			accountId: t.String({ minLength: 1 }),
			remote: t.String({ minLength: 1 })
		}),
		response: t.Object({
			fork: HOSTED_REPO_SCHEMA,
			forkRemote: t.String(),
			upstreamRemote: t.Union([t.String(), t.Null()]),
			pushed: t.Boolean(),
			pushMessage: t.Union([t.String(), t.Null()])
		})
	}, async ({ data, conn }) => {
		debug.log('path', `git-hosting:fork ${data.remote}`);
		const ctx = gitRepoContext(conn, data.projectId);
		return withRepoLock(ctx, { category: 'push', label: 'Fork', target: data.remote }, () =>
			repoService.fork(ctx.projectId, ctx.root, { accountId: data.accountId, remote: data.remote }));
	})

	.http('git-hosting:can-push', {
		data: t.Object({ projectId: t.String(), remote: t.String({ minLength: 1 }) }),
		response: t.Object({
			canPush: t.Union([t.Boolean(), t.Null()]),
			accountId: t.Union([t.String(), t.Null()]),
			repo: t.Union([HOSTED_REPO_SCHEMA, t.Null()])
		})
	}, async ({ data, conn }) => {
		const { project, root } = requireProjectWorkspace(conn, data.projectId);
		return repoService.canPush(project.id, root, data.remote);
	})

	.http('git-hosting:commit-statuses', {
		data: t.Object({
			projectId: t.String(),
			shas: t.Array(t.String({ pattern: '^[0-9a-fA-F]{7,64}$' }), { maxItems: 60 })
		}),
		response: t.Array(t.Object({
			sha: t.String(),
			state: t.Union([t.Literal('success'), t.Literal('failure'), t.Literal('pending'), t.Literal('none')]),
			url: t.Union([t.String(), t.Null()]),
			summary: t.String()
		}))
	}, async ({ data, conn }) => {
		const { project } = requireProjectWorkspace(conn, data.projectId);
		return repoService.commitStatuses(project.id, project.path, data.shas);
	});

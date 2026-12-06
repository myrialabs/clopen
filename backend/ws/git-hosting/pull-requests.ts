/**
 * Opening a pull request from the branch in front of you.
 *
 *   git-hosting:pr-context   everything the composer needs, in one call
 *   git-hosting:pr-draft     an AI-written title and body for this branch
 *   git-hosting:pr-create    create it
 *   git-hosting:pr-ready     take a draft out of draft
 *   git-hosting:pr-merge     merge it, with the commit message the user saw
 *   git-hosting:pr-local-state / git-hosting:pr-cleanup   tidy the branch up afterwards
 *
 * `pr-create` is the only outward-facing write in this surface: it publishes to
 * a repository other people watch. It is deliberately three steps rather than
 * one button — context, then a draft the user reads and edits, then create —
 * because "open a PR" is not an action anyone should be able to take by
 * mis-clicking, and a description nobody read is worse than no description.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import {
	applyConfiguredTransition,
	buildPullRequestContext,
	cleanUpLocalBranch,
	draftPullRequestDescription,
	dropRemoteTrackingRef,
	pushPullRequestHead,
	readPullRequestLocalState,
	upstreamRemoteOf,
	itemService
} from '$backend/git-hosting';
import { itemLinkQueries } from '$backend/database/queries';
import type { EngineType } from '$shared/types/unified';
import type { MergeCleanupStep } from '$shared/types/git-hosting';
import { identityEnvForRemote } from '../git/identity-context';
import { gitRepoContext, withRepoLock } from '../git/repo-context';
import { resolveHostingProject } from './context';
import { announceHostingChanged } from './events';
import {
	MERGE_CLEANUP_STEP_SCHEMA,
	MERGE_METHOD_SCHEMA,
	PR_CONTEXT_SCHEMA,
	PR_LOCAL_STATE_SCHEMA,
	HOST_ITEM_SCHEMA
} from './schemas';
import { debug } from '$shared/utils/logger';

export const pullRequestHandler = createRouter()
	.http('git-hosting:pr-context', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			/** Re-read for another local branch, when the composer's head changes. */
			head: t.Optional(t.String({ maxLength: 250 }))
		}),
		response: PR_CONTEXT_SCHEMA
	}, async ({ data, conn }) => {
		// The VIEWED workspace when this is the current project: a pull request is
		// opened from the branch the user is looking at, which in a worktree
		// session is not the main tree. For any other project it is that
		// project's own root, since this connection's worktree is not there.
		const { projectId, root } = resolveHostingProject(conn, data.projectId);
		return buildPullRequestContext(projectId, root, data.head);
	})

	/**
	 * Push the head branch, then answer with the context again.
	 *
	 * A write, but the mildest one in this file: it publishes commits the user
	 * already made to a branch that tracks nothing, which is the step the
	 * composer would otherwise send them to another panel to perform.
	 */
	.http('git-hosting:pr-push', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			head: t.String({ minLength: 1, maxLength: 250 })
		}),
		response: PR_CONTEXT_SCHEMA
	}, async ({ data, conn }) => {
		const { projectId, root } = resolveHostingProject(conn, data.projectId);
		return pushPullRequestHead(projectId, root, data.head);
	})

	.http('git-hosting:pr-draft', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			base: t.String({ minLength: 1 }),
			head: t.String({ minLength: 1 }),
			engine: t.String({ minLength: 1 }),
			/** Hint only — the backend re-derives it from the engine catalog. */
			providerSlug: t.Optional(t.String()),
			modelId: t.String({ minLength: 1 })
		}),
		response: t.Object({
			title: t.String(),
			body: t.String()
		})
	}, async ({ data, conn }) => {
		const { projectId, root } = resolveHostingProject(conn, data.projectId);

		return draftPullRequestDescription({
			projectId,
			cwd: root,
			base: data.base,
			head: data.head,
			engine: data.engine as EngineType,
			...(data.providerSlug && { providerSlug: data.providerSlug }),
			modelId: data.modelId
		});
	})

	.http('git-hosting:pr-create', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			title: t.String({ minLength: 1, maxLength: 400 }),
			body: t.String({ maxLength: 65_536 }),
			base: t.String({ minLength: 1 }),
			head: t.String({ minLength: 1 }),
			isDraft: t.Boolean()
		}),
		response: t.Object({
			item: HOST_ITEM_SCHEMA,
			transitionedTo: t.Union([t.String(), t.Null()]),
			transitionError: t.Union([t.String(), t.Null()])
		})
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);

		const item = await itemService.createPullRequest(projectId, {
			title: data.title,
			body: data.body,
			base: data.base,
			head: data.head,
			isDraft: data.isDraft
		});

		// If this branch came from an issue, the configured "on PR open"
		// transition applies to THAT issue, not to the pull request we just
		// created. Off by default, and a failure is reported rather than thrown —
		// the pull request exists either way, and hiding it behind an error about
		// a label would be the wrong headline.
		const { repo } = await itemService.require(projectId);
		const link = itemLinkQueries.getByBranch(projectId, data.head);
		const transition = link && link.item_kind === 'issue'
			? await applyConfiguredTransition(
				projectId,
				'issue',
				link.item_identifier,
				repo.behaviour.transitionOnPrOpen
			)
			: { applied: null, error: null };

		announceHostingChanged(projectId);
		debug.log('git-hosting', `Opened pull request ${item.identifier} from ${data.head}`);

		return { item, transitionedTo: transition.applied, transitionError: transition.error };
	})

	/**
	 * Merge a pull request.
	 *
	 * The most outward-facing action in this surface — it changes what is on the
	 * default branch for everyone. The client confirms, names the method
	 * explicitly, and the method is validated against what the repository
	 * actually allows on the provider's side rather than trusted from here.
	 */
	.http('git-hosting:pr-merge', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			id: t.String({ minLength: 1 }),
			method: MERGE_METHOD_SCHEMA,
			title: t.Optional(t.String({ maxLength: 400 })),
			message: t.Optional(t.String({ maxLength: 65_536 }))
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);

		await itemService.mergePullRequest(projectId, data.id, {
			method: data.method,
			...(data.title && { title: data.title }),
			// Kept when empty: an empty description is a choice the user made.
			...(data.message !== undefined && { message: data.message })
		});

		announceHostingChanged(projectId);
		debug.log('git-hosting', `Merged pull request ${data.id} with ${data.method}`);
		return { ok: true };
	})

	.http('git-hosting:pr-ready', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			id: t.String({ minLength: 1 })
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		await itemService.markReadyForReview(projectId, data.id);
		announceHostingChanged(projectId);
		debug.log('git-hosting', `Marked pull request ${data.id} ready for review`);
		return { ok: true };
	})

	/**
	 * The head branch as this workspace has it, so the merge dialog offers
	 * only the cleanup that can actually happen here.
	 */
	.http('git-hosting:pr-local-state', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			head: t.String({ minLength: 1, maxLength: 250 }),
			headSha: t.Optional(t.String({ maxLength: 64 }))
		}),
		response: PR_LOCAL_STATE_SCHEMA
	}, async ({ data, conn }) => {
		const { root, isCurrent } = resolveHostingProject(conn, data.projectId);
		if (!isCurrent) return { branchExists: false, isCurrent: false, matchesHead: false, hasChanges: false };
		return readPullRequestLocalState(root, data.head, data.headSha ?? null);
	})

	/**
	 * Tidy up after a merge: the head on the provider, then this workspace.
	 *
	 * The pull request is re-read here rather than trusting the client's
	 * branch names, and nothing runs unless it really has merged — deleting
	 * the head of an open pull request would close it.
	 */
	.http('git-hosting:pr-cleanup', {
		data: t.Object({
			projectId: t.Optional(t.String()),
			id: t.String({ minLength: 1 }),
			deleteRemoteBranch: t.Boolean(),
			cleanUpLocal: t.Boolean()
		}),
		response: t.Object({ steps: t.Array(MERGE_CLEANUP_STEP_SCHEMA) })
	}, async ({ data, conn }) => {
		const { projectId, root, isCurrent } = resolveHostingProject(conn, data.projectId);
		const item = await itemService.get(projectId, 'pull-request', data.id);
		const head = item.headBranch;
		const base = item.baseBranch;
		if (!item.mergeability?.merged || !head || !base) {
			throw new Error('This pull request has not merged, so its branch is left alone');
		}

		const steps: MergeCleanupStep[] = [];
		// Read before the local branch can be deleted: its config goes with it.
		const { repo } = await itemService.require(projectId);
		const fallbackRemote = repo.push.remote ?? 'origin';
		const headRemote = isCurrent ? (await upstreamRemoteOf(root, head)) ?? fallbackRemote : fallbackRemote;

		let remoteGone = false;
		if (data.deleteRemoteBranch) {
			// A fork's branch is deletable only when the fork is this project's
			// own push repository; a stranger's fork is not ours to touch.
			const ownFork = item.isCrossRepository === true && !!item.headRepo && item.headRepo === repo.push.locator;
			if (item.isCrossRepository && !ownFork) {
				steps.push({ label: `Delete ${head} on the remote`, status: 'skipped', detail: 'It lives in someone else\'s fork, which is not this project\'s to delete.' });
			} else {
				try {
					const outcome = await itemService.deleteBranch(projectId, head, ownFork ? 'push' : 'home');
					remoteGone = true;
					steps.push({
						label: `Delete ${head} on the remote`,
						status: outcome === 'deleted' ? 'done' : 'skipped',
						detail: outcome === 'gone' ? 'It was already deleted.' : null
					});
				} catch (error) {
					steps.push({ label: `Delete ${head} on the remote`, status: 'failed', detail: error instanceof Error ? error.message : String(error) });
				}
			}
		}

		if (data.cleanUpLocal || remoteGone) {
			if (!isCurrent) {
				if (data.cleanUpLocal) {
					steps.push({ label: `Clean up local ${head}`, status: 'skipped', detail: 'This is not the workspace being viewed.' });
				}
			} else {
				const ctx = gitRepoContext(conn, projectId, undefined, root);
				await withRepoLock(ctx, { category: 'branch', label: 'Clean up after merge', target: head }, async () => {
					if (remoteGone) await dropRemoteTrackingRef(root, headRemote, head);
					if (!data.cleanUpLocal) return;
					steps.push(...await cleanUpLocalBranch({
						cwd: root,
						head,
						base,
						headSha: item.headSha ?? null,
						envFor: (remote) => identityEnvForRemote(projectId, root, remote)
					}));
				});
			}
		}

		announceHostingChanged(projectId);
		return { steps };
	});

/**
 * Issues and pull requests on the project's repository, provider-agnostic.
 *
 * Every call starts from the project, not from an account: the repository and
 * the account that reads it are resolved by `repo-context.ts`, the same answer
 * the Git panel shows. A client cannot ask for "this account's view" of a
 * project any more, which is what let the item list and the panel's header
 * name two different repositories.
 *
 * The credential is decoded HERE and dies here. No function in this file
 * returns it, and the shapes the routes serialise have nowhere to put it.
 */

import { integrationAccountQueries, itemLinkQueries, projectQueries } from '$backend/database/queries';
import type {
	CheckLogBundle,
	CheckRun,
	CommentSource,
	CommitDetail,
	CommitRef,
	FileChange,
	FileContent,
	HostComment,
	HostItem,
	HostItemDetail,
	HostItemKind,
	HostItemPage,
	HostItemQuery,
	HostItemStateOption,
	HostRepoContext,
	MergeMethod,
	PullRequestDraft
} from '$shared/types/git-hosting';
import { credentialsForUse } from './credentials';
import { loadGitHostingContext } from './repo-context';
import { hostAccountById, type HostAccountRef } from './accounts';
import type { HostAdapter, HostContext, HostItemsApi, ProbeResult } from './types';

export interface ResolvedItems {
	repo: HostRepoContext;
	adapter: HostAdapter;
	items: HostItemsApi;
	context: HostContext;
}

/**
 * The `home` repository, its account and a current credential — or a clear
 * reason there are none.
 *
 * Always resolved against the project's MAIN tree. A worktree is a copy that
 * carries the same `.git`, so its remotes are the same — but the main tree is
 * the one a remote change is made in, and the one the Git panel reads.
 */
async function resolve(projectId: string): Promise<{ repo: HostRepoContext; ref: HostAccountRef; context: HostContext }> {
	const project = projectQueries.getById(projectId);
	if (!project) throw new Error('That project no longer exists');
	const { repo, problem } = await loadGitHostingContext(projectId, project.path);
	if (!repo) throw new Error('No remote of this repository is on a service Clopen knows');
	if (problem?.kind === 'connect') throw new Error(`Connect a ${repo.home.host} account to read ${repo.home.locator}`);

	const ref = repo.home.accountId ? hostAccountById(repo.home.accountId) : null;
	if (!ref) throw new Error(`The account for ${repo.home.locator} is not connected or is switched off`);

	return {
		repo,
		ref,
		context: {
			projectId,
			account: ref.account,
			credentials: await credentialsForUse(ref.account),
			locator: repo.home.locator,
			pushLocator: repo.push.locator,
			behaviour: repo.behaviour
		}
	};
}

/** Every item route resolves through here. */
async function require(projectId: string): Promise<ResolvedItems> {
	const { repo, ref, context } = await resolve(projectId);
	const items = ref.adapter.items;
	if (!items) throw new Error(`Clopen cannot read issues and pull requests from ${ref.adapter.serviceName} yet`);
	return { repo, adapter: ref.adapter, items, context };
}

export const itemService = {
	require,

	async list(projectId: string, query: HostItemQuery): Promise<HostItemPage> {
		const { items, context } = await require(projectId);
		return items.list(context, query);
	},

	async get(projectId: string, kind: HostItemKind, id: string): Promise<HostItemDetail> {
		const { items, context } = await require(projectId);
		return items.get(context, kind, id);
	},

	async listStates(projectId: string, kind: HostItemKind): Promise<HostItemStateOption[]> {
		const { items, context } = await require(projectId);
		return items.listStates(context, kind);
	},

	async comment(projectId: string, kind: HostItemKind, id: string, body: string): Promise<HostComment> {
		const { items, context } = await require(projectId);
		if (!items.capabilities.comments) throw new Error('This service does not accept comments');
		return items.comment(context, kind, id, body);
	},

	async transition(projectId: string, kind: HostItemKind, id: string, state: string): Promise<void> {
		const { items, context } = await require(projectId);
		if (!items.capabilities.transitions) throw new Error('This service does not support state changes');
		await items.transition(context, kind, id, state);
	},

	/** CI runs on a branch of `home`. Not gated on items: every service with runs shows them. */
	async listRuns(projectId: string, branch: string): Promise<CheckRun[]> {
		const { ref, context } = await resolve(projectId);
		if (!ref.adapter.checks.listRuns) return [];
		return ref.adapter.checks.listRuns(context, branch);
	},

	async fetchRunLogs(projectId: string, runId: string): Promise<CheckLogBundle> {
		const { ref, context } = await resolve(projectId);
		if (!ref.adapter.checks.fetchRunLogs) throw new Error('This service does not expose CI logs');
		return ref.adapter.checks.fetchRunLogs(context, runId);
	},

	async updateItem(
		projectId: string,
		kind: HostItemKind,
		id: string,
		patch: { title?: string; body?: string }
	): Promise<void> {
		const { items, context } = await require(projectId);
		if (!items.updateItem) throw new Error('This service cannot edit items');
		await items.updateItem(context, kind, id, patch);
	},

	async listLabels(projectId: string): Promise<string[]> {
		const { items, context } = await require(projectId);
		if (!items.listLabels) return [];
		return items.listLabels(context);
	},

	async updateComment(
		projectId: string,
		comment: { id: string; source: CommentSource },
		body: string
	): Promise<HostComment> {
		const { items, context } = await require(projectId);
		if (!items.updateComment) throw new Error('This service cannot edit comments');
		return items.updateComment(context, comment, body);
	},

	async deleteComment(projectId: string, comment: { id: string; source: CommentSource }): Promise<void> {
		const { items, context } = await require(projectId);
		if (!items.deleteComment) throw new Error('This service cannot delete comments');
		await items.deleteComment(context, comment);
	},

	async mergePullRequest(
		projectId: string,
		id: string,
		options: { method: MergeMethod; title?: string; message?: string }
	): Promise<void> {
		const { items, context } = await require(projectId);
		if (!items.mergePullRequest) throw new Error('This service cannot merge pull requests');
		await items.mergePullRequest(context, id, options);
	},

	async markReadyForReview(projectId: string, id: string): Promise<void> {
		const { items, context } = await require(projectId);
		if (!items.markReadyForReview) throw new Error('This service cannot take a pull request out of draft');
		await items.markReadyForReview(context, id);
	},

	/**
	 * Delete a branch in `home`, or in `push` — the project's own fork, where a
	 * cross-repository pull request's head lives. Any other repository is not
	 * this project's to delete from.
	 */
	async deleteBranch(projectId: string, branch: string, where: 'home' | 'push' = 'home'): Promise<'deleted' | 'gone'> {
		const { items, context } = await require(projectId);
		if (!items.deleteBranch) throw new Error('This service cannot delete branches');
		return items.deleteBranch(where === 'push' ? { ...context, locator: context.pushLocator } : context, branch);
	},

	async listCommits(projectId: string, id: string): Promise<CommitRef[]> {
		const { items, context } = await require(projectId);
		if (!items.listCommits) return [];
		return items.listCommits(context, id);
	},

	async listFiles(projectId: string, id: string): Promise<FileChange[]> {
		const { items, context } = await require(projectId);
		if (!items.listFiles) return [];
		return items.listFiles(context, id);
	},

	async commitDetail(projectId: string, sha: string): Promise<CommitDetail> {
		const { items, context } = await require(projectId);
		if (!items.commitDetail) throw new Error('This service cannot open a commit');
		return items.commitDetail(context, sha);
	},

	async fetchFileContent(projectId: string, path: string, ref: string, blobSha?: string): Promise<FileContent> {
		const { items, context } = await require(projectId);
		if (!items.fetchFileContent) throw new Error('This service cannot read file contents');
		return items.fetchFileContent(context, path, ref, blobSha);
	},

	async listAssignees(projectId: string): Promise<string[]> {
		const { items, context } = await require(projectId);
		if (!items.listAssignees) return [];
		return items.listAssignees(context);
	},

	async setAssignees(projectId: string, kind: HostItemKind, id: string, logins: string[]): Promise<void> {
		const { items, context } = await require(projectId);
		if (!items.setAssignees) throw new Error('This service cannot change assignees');
		await items.setAssignees(context, kind, id, logins);
	},

	async setLabels(projectId: string, kind: HostItemKind, id: string, labels: string[]): Promise<void> {
		const { items, context } = await require(projectId);
		if (!items.setLabels) throw new Error('This service cannot change labels');
		await items.setLabels(context, kind, id, labels);
	},

	async setReviewers(projectId: string, id: string, logins: string[]): Promise<void> {
		const { items, context } = await require(projectId);
		if (!items.setReviewers) throw new Error('This service cannot request reviewers');
		await items.setReviewers(context, id, logins);
	},

	async createIssue(
		projectId: string,
		draft: { title: string; body: string; assignees: string[]; labels: string[] }
	): Promise<HostItem> {
		const { items, context } = await require(projectId);
		if (!items.createIssue) throw new Error('This service cannot create issues');
		return items.createIssue(context, draft);
	},

	async createPullRequest(projectId: string, draft: PullRequestDraft): Promise<HostItem> {
		const { items, context } = await require(projectId);
		if (!items.createPullRequest) throw new Error('This service cannot open pull requests');

		const created = await items.createPullRequest(context, draft);

		// Record the pull request against the branch, so re-opening the composer
		// on this branch finds it instead of offering to create a second one.
		itemLinkQueries.upsert({
			projectId,
			locator: context.locator,
			itemKind: 'pull-request',
			itemIdentifier: created.identifier,
			itemTitle: created.title,
			itemUrl: created.url,
			branch: draft.head
		});

		return created;
	},

	async findPullRequestForBranch(projectId: string, branch: string): Promise<HostItem | null> {
		const { items, context } = await require(projectId);
		if (!items.findPullRequestForBranch) return null;
		return items.findPullRequestForBranch(context, branch);
	},

	/**
	 * The branch a pull request should target: what git already knows about
	 * the home remote, and only when it knows nothing, the service.
	 */
	async defaultBranch(projectId: string): Promise<string> {
		const { repo, items, context } = await require(projectId);
		return repo.home.defaultBranch ?? items.defaultBranch(context);
	},

	/**
	 * Health for an account, against the repository it serves for a project.
	 *
	 * Null means "not mine to answer": the account does not serve this
	 * project's repository, or its service has no item adapter, and the hub
	 * falls back to the sign-in check.
	 */
	async probe(accountId: string, projectId: string | null): Promise<ProbeResult | null> {
		if (!projectId) return null;
		const account = integrationAccountQueries.getById(accountId);
		if (!account) return null;
		const resolved = await resolve(projectId).catch(() => null);
		if (!resolved || resolved.ref.account.id !== accountId) return null;
		const items = resolved.ref.adapter.items;
		return items ? items.probe(resolved.context) : null;
	}
};

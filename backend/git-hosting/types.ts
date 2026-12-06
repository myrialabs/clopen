/**
 * The git hosting adapter contract — ONE per service.
 *
 * The core is the service and the account on it: who am I, where can I create
 * a repository, which repositories can I pick, make one, fork one, and where on
 * the web is all of it. Two groups hang off it:
 *
 *   checks   CI — the roll-up per commit, and for services that expose them,
 *            the runs on a branch and a failing run's logs.
 *   items    issues and pull requests. Optional: a service Clopen can push to
 *            but cannot yet read issues from (Gitea, Bitbucket) has none, and
 *            the panel hides what is absent rather than asking which service
 *            this is.
 *
 * `credentials` is the account's decoded credential object, already refreshed
 * (see `credentials.ts`). An adapter reads `token`, `baseUrl` and whatever its
 * service needs, and never returns any of it.
 */

import type { IntegrationAccountRow } from '$backend/database/queries';
import type {
	CheckLogBundle,
	CheckRun,
	CommentSource,
	CommitCiStatus,
	CommitDetail,
	CommitRef,
	FileChange,
	FileContent,
	GitHostKind,
	HostComment,
	HostedRepo,
	HostItem,
	HostItemCapabilities,
	HostItemDetail,
	HostItemKind,
	HostItemPage,
	HostItemQuery,
	HostItemStateOption,
	HostLinks,
	HostOwner,
	HostRepoPage,
	HostTemplateOption,
	HostViewer,
	MergeMethod,
	PullRequestDraft,
	RepoBehaviour
} from '$shared/types/git-hosting';

export type HostCredentials = Record<string, string>;

export interface CreateRepoInput {
	owner: HostOwner;
	name: string;
	description: string;
	isPrivate: boolean;
}

export interface RepoQuery {
	search?: string;
	/** Only repositories under this owner. */
	owner?: string;
	page: number;
}

/** One repository, through one account — all a CI call needs. */
export interface HostRepoAccess {
	credentials: HostCredentials;
	/** `owner/name` on the service. */
	locator: string;
}

/**
 * Everything an item call needs.
 *
 * Assembled by the item service from the project's resolved repository and
 * never leaves the backend — no route serialises it, and an adapter must not
 * put the credential anywhere a `HostItem` can carry it back out.
 */
export interface HostContext extends HostRepoAccess {
	projectId: string;
	account: IntegrationAccountRow;
	/**
	 * Where the project's branches are pushed. The same as `locator` unless the
	 * project works from a fork, in which case pull requests are opened from
	 * here into `locator`.
	 */
	pushLocator: string;
	behaviour: RepoBehaviour;
}

export type ProbeResult = { status: 'ok' | 'needs_auth' | 'needs_config' | 'error'; detail: string | null };

export interface HostChecksApi {
	/** CI roll-up per commit, in the order asked. Commits the service never saw report `none`. */
	commitStatuses(access: HostRepoAccess, shas: string[]): Promise<CommitCiStatus[]>;
	/** CI runs for a branch. Absent when the service exposes no runs. */
	listRuns?(access: HostRepoAccess, branch: string): Promise<CheckRun[]>;
	/** Logs for one run, already trimmed to a size a prompt can carry. */
	fetchRunLogs?(access: HostRepoAccess, runId: string): Promise<CheckLogBundle>;
}

export interface HostItemsApi {
	capabilities: HostItemCapabilities;

	/**
	 * Can this account read the repository? Runs from the hub's health button.
	 * A token that is valid but lacks a permission must fail HERE, with the
	 * missing permission named — not three clicks later as a 403.
	 */
	probe(context: HostContext): Promise<ProbeResult>;

	/** States an item of this kind can be moved to. */
	listStates(context: HostContext, kind: HostItemKind): Promise<HostItemStateOption[]>;

	list(context: HostContext, query: HostItemQuery): Promise<HostItemPage>;
	get(context: HostContext, kind: HostItemKind, id: string): Promise<HostItemDetail>;
	comment(context: HostContext, kind: HostItemKind, id: string, body: string): Promise<HostComment>;
	transition(context: HostContext, kind: HostItemKind, id: string, state: string): Promise<void>;

	/** The branch a pull request targets by default, when no remote names it locally. */
	defaultBranch(context: HostContext): Promise<string>;

	/**
	 * The ref a pull request's head can be fetched from in the home
	 * repository. It exists for a fork's pull request too, whose branch the
	 * home repository does not have.
	 */
	pullHeadRef?(id: string): string;

	createPullRequest?(context: HostContext, draft: PullRequestDraft): Promise<HostItem>;
	/** An open pull request whose head is this branch of the push repository, when there is one. */
	findPullRequestForBranch?(context: HostContext, branch: string): Promise<HostItem | null>;

	/** Change an item's title, body, or both. */
	updateItem?(
		context: HostContext,
		kind: HostItemKind,
		id: string,
		patch: { title?: string; body?: string }
	): Promise<void>;
	/** Labels this repository defines, for the filter panel. */
	listLabels?(context: HostContext): Promise<string[]>;

	/**
	 * Editing and deleting a comment.
	 *
	 * `source` travels because a service may keep review comments on a
	 * different endpoint from the discussion thread — GitHub does, and using the
	 * wrong one is a 404 rather than a permission error.
	 */
	updateComment?(
		context: HostContext,
		comment: { id: string; source: CommentSource },
		body: string
	): Promise<HostComment>;
	deleteComment?(
		context: HostContext,
		comment: { id: string; source: CommentSource }
	): Promise<void>;

	/** Merge a pull request. Outward-facing: the caller confirms first. */
	mergePullRequest?(
		context: HostContext,
		id: string,
		/** `message` is sent as given, empty included — it is what the user saw. */
		options: { method: MergeMethod; title?: string; message?: string }
	): Promise<void>;
	/** Take a draft pull request out of draft. */
	markReadyForReview?(context: HostContext, id: string): Promise<void>;
	/** Delete a branch of the HOME repository. `gone` when it was already deleted. */
	deleteBranch?(context: HostContext, branch: string): Promise<'deleted' | 'gone'>;

	listCommits?(context: HostContext, id: string): Promise<CommitRef[]>;
	/** One commit's message, stats and files — what a list row cannot carry. */
	commitDetail?(context: HostContext, sha: string): Promise<CommitDetail>;
	/**
	 * One file's full text, for the in-app viewer.
	 *
	 * `blobSha` is the preferred address when the caller has one; `ref` is the
	 * fallback for call sites that only know a branch.
	 */
	fetchFileContent?(
		context: HostContext,
		path: string,
		ref: string,
		blobSha?: string
	): Promise<FileContent>;
	listFiles?(context: HostContext, id: string): Promise<FileChange[]>;

	/** People this item can be assigned to. */
	listAssignees?(context: HostContext): Promise<string[]>;
	setAssignees?(context: HostContext, kind: HostItemKind, id: string, logins: string[]): Promise<void>;
	/** Replace an item's labels with exactly these. */
	setLabels?(context: HostContext, kind: HostItemKind, id: string, labels: string[]): Promise<void>;
	/** Make these exactly the pull request's requested reviewers. Candidates come from `listAssignees`. */
	setReviewers?(context: HostContext, id: string, logins: string[]): Promise<void>;

	createIssue?(
		context: HostContext,
		draft: { title: string; body: string; assignees: string[]; labels: string[] }
	): Promise<HostItem>;
}

export interface HostAdapter {
	kind: GitHostKind;
	/** The service's display name, for messages. */
	serviceName: string;

	/** `https://github.com`, or the self-hosted root. */
	webBase(credentials: HostCredentials): string;
	/** Hostname git remotes on this account point at. */
	host(credentials: HostCredentials): string;
	/** `owner/name` for a remote on this account's host, or null when it is not. */
	locatorFromRemote(url: string, credentials: HostCredentials): string | null;

	/**
	 * The username git should send alongside the token over HTTPS. Services
	 * disagree — GitHub ignores it, GitLab wants `oauth2`, Bitbucket a fixed
	 * marker — and a wrong one is a 401 that looks like a bad token.
	 */
	gitUsername(credentials: HostCredentials): string;

	viewer(credentials: HostCredentials): Promise<HostViewer>;
	/** The signed-in user first, then every organisation/group/workspace they can create in. */
	listOwners(credentials: HostCredentials): Promise<HostOwner[]>;
	listRepos(credentials: HostCredentials, query: RepoQuery): Promise<HostRepoPage>;
	getRepo(credentials: HostCredentials, locator: string): Promise<HostedRepo>;
	createRepo(credentials: HostCredentials, input: CreateRepoInput): Promise<HostedRepo>;
	/** Fork into the signed-in user's namespace. Resolves once the fork is usable. */
	fork(credentials: HostCredentials, locator: string): Promise<HostedRepo>;

	links(credentials: HostCredentials, locator: string): HostLinks;

	/** Optional: services that can generate a .gitignore and a license text. */
	templates?: {
		gitignoreList(credentials: HostCredentials): Promise<HostTemplateOption[]>;
		gitignore(credentials: HostCredentials, key: string): Promise<string>;
		licenseList(credentials: HostCredentials): Promise<HostTemplateOption[]>;
		license(credentials: HostCredentials, key: string, holder: { year: string; fullname: string }): Promise<string>;
	};

	checks: HostChecksApi;
	items?: HostItemsApi;
}

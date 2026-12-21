/**
 * Git hosting — the vocabulary the Git panel uses to talk about the service a
 * repository lives on: GitHub, GitLab, Gitea/Forgejo or Bitbucket.
 *
 * One domain, three layers of it:
 *
 *   - the SERVICE and the account on it: who am I, where can I publish, which
 *     repositories can I pick, fork, web links;
 *   - the REPOSITORY this project looks at, resolved from its git remotes
 *     (`HostRepoContext`) — the one answer every surface reads;
 *   - the ITEMS on that repository: issues and pull requests, their
 *     discussion, and the CI that runs on them.
 *
 * A service that hosts repositories without Clopen being able to show its
 * issues (Gitea and Bitbucket today) simply has no item capabilities.
 *
 * Nothing here carries a credential.
 */

/** The hosting services Clopen has an adapter for. Also their integration provider ids. */
export const GIT_HOST_KINDS = ['github', 'gitlab', 'gitea', 'bitbucket'] as const;

export type GitHostKind = typeof GIT_HOST_KINDS[number];

/** A user or organisation a repository can be created under. */
export interface HostOwner {
	login: string;
	kind: 'user' | 'org';
	/** Display name, when the service has one distinct from the login. */
	name: string | null;
	avatarUrl: string | null;
}

/** One repository on the service, as the pickers show it. */
export interface HostedRepo {
	/** `owner/name` — or `group/subgroup/name` on GitLab. The adapter's locator. */
	fullName: string;
	owner: string;
	name: string;
	description: string | null;
	isPrivate: boolean;
	isFork: boolean;
	/** `owner/name` of the repository this was forked from, when the service says. */
	parentFullName: string | null;
	defaultBranch: string | null;
	cloneUrlHttps: string;
	cloneUrlSsh: string | null;
	webUrl: string;
	updatedAt: string | null;
	/** Whether the signed-in account may push. Null when the service did not say. */
	canPush: boolean | null;
}

export interface HostRepoPage {
	repos: HostedRepo[];
	hasMore: boolean;
}

/** Who a connected account is, and what its token was granted. */
export interface HostViewer {
	login: string;
	name: string | null;
	avatarUrl: string | null;
	/** Scopes the token carries, when the service reports them. Null = not reported. */
	scopes: string[] | null;
	/** Scopes Clopen needs that this token lacks. Empty when nothing is missing. */
	missingScopes: string[];
}

/** URL patterns for one repository. `{placeholders}` are filled in by the client. */
export interface HostLinks {
	repo: string;
	/** `{sha}` */
	commit: string;
	/** `{branch}` */
	branch: string;
	/** `{ref}` `{path}` and optionally `{line}` — see `fileLine`. */
	file: string;
	/** Appended to `file` when a line is known. `{line}` */
	fileLine: string;
	/** `{base}` `{head}` */
	compare: string;
	/** Start a pull/merge request from `{head}` into `{base}` on the web. */
	newPullRequest: string;
}

/** The roll-up of every CI signal on one commit. */
export type CommitCiState = 'success' | 'failure' | 'pending' | 'none';

export interface CommitCiStatus {
	sha: string;
	state: CommitCiState;
	/** Where the service shows the runs for this commit, when it has one page for them. */
	url: string | null;
	/** "3 of 4 checks passed" — the tooltip. */
	summary: string;
}

/** A connected account that can serve a host, as the Git panel needs it. */
export interface HostAccount {
	accountId: string;
	provider: GitHostKind;
	providerName: string;
	label: string;
	host: string;
	/** Login of the account, when known. Decides what the user may edit. */
	login: string | null;
	status: 'ok' | 'needs_auth' | 'needs_config' | 'error' | 'unknown';
	statusDetail: string | null;
}

/** One git remote, matched against the connected accounts. */
export interface HostRemote {
	name: string;
	url: string;
	host: string | null;
	/** The service this host belongs to, when one is recognised. */
	provider: GitHostKind | null;
	/** The repository locator on that service — `owner/name`. */
	locator: string | null;
	/** The account that answers for this remote, when one is connected. */
	accountId: string | null;
	links: HostLinks | null;
	/** The remote's default branch as git knows it locally — what a compare starts from. */
	defaultBranch: string | null;
}

/**
 * One repository on a service, as the resolver settled on it.
 *
 * `remote` is null when a pin names a repository that none of the project's
 * remotes points at — a monorepo whose issues live elsewhere.
 */
export interface HostRepoRef {
	remote: string | null;
	provider: GitHostKind;
	host: string;
	/** `owner/name`, or `group/subgroup/name` on GitLab. */
	locator: string;
	/** The account that answers for it. Null when none is connected. */
	accountId: string | null;
	links: HostLinks | null;
	/** The default branch as git knows it locally, when a remote names it. */
	defaultBranch: string | null;
}

/** What the project chose by hand. Either half may be empty. */
export interface HostRepoPin {
	accountId: string | null;
	locator: string | null;
}

/**
 * The repository this project looks at.
 *
 * Derived from the remotes on every read; only a pin is stored. In the fork
 * workflow `home` is the parent — where issues live and pull requests go —
 * and `push` is the fork the branches are pushed to. Otherwise both are the
 * same repository.
 */
export interface HostRepoContext {
	home: HostRepoRef;
	push: HostRepoRef;
	isFork: boolean;
	/** `pinned` when a person chose the account or the repository. */
	source: 'detected' | 'pinned';
	pin: HostRepoPin | null;
	/** The account `home` is read through. */
	account: HostAccount | null;
	/** What the service can do with issues and pull requests. Null when Clopen has no adapter for them. */
	capabilities: HostItemCapabilities | null;
	behaviour: RepoBehaviour;
	/** Repository locators on the remotes, for the repository picker. */
	candidates: string[];
}

/**
 * The one thing standing between the project and its repository, with the
 * action that fixes it. Null when nothing is.
 */
export type GitHostingProblem =
	/** A remote is on a service no connected account serves. */
	| { kind: 'connect'; provider: GitHostKind; host: string }
	/** The account serving it can no longer sign in. */
	| { kind: 'sign-in'; provider: GitHostKind; accountId: string; detail: string | null };

/**
 * Everything the Git panel needs to know about hosting for one project,
 * resolved in a single call.
 */
export interface GitHostingContext {
	remotes: HostRemote[];
	accounts: HostAccount[];
	/** Null when no remote is on a service Clopen recognises. */
	repo: HostRepoContext | null;
	problem: GitHostingProblem | null;
}

/** A .gitignore template or license the service can generate. */
export interface HostTemplateOption {
	key: string;
	name: string;
}

export interface HostTemplates {
	gitignore: HostTemplateOption[];
	licenses: HostTemplateOption[];
	/** The .gitignore template that matches this project's files, when one does. */
	suggestedGitignore: string | null;
	/** Which of the three files already exist, so the form does not offer to clobber them. */
	existing: { gitignore: boolean; license: boolean; readme: boolean };
	/** True when the repository has no commit yet — publishing must create one. */
	needsFirstCommit: boolean;
	/** How many files the first commit would contain. */
	pendingFiles: number;
}

export interface PublishRepoInput {
	accountId: string;
	owner: string;
	name: string;
	description: string;
	isPrivate: boolean;
	remoteName: string;
	gitignore: string | null;
	license: string | null;
	readme: boolean;
	/** Stage everything and commit it, when the repository has no commit yet. */
	createFirstCommit: boolean;
	protocol: 'https' | 'ssh';
}

export interface PublishRepoResult {
	repo: HostedRepo;
	remoteName: string;
	pushed: boolean;
	/** Why the push did not happen, when it did not. */
	pushMessage: string | null;
	/** Folders missing from the first commit because they are repositories of their own. */
	skippedRepos: string[];
}

export interface ForkResult {
	fork: HostedRepo;
	/** Remote name the fork was added under. */
	forkRemote: string;
	/** Where the original now lives, when the remotes were renamed. */
	upstreamRemote: string | null;
	pushed: boolean;
	pushMessage: string | null;
}

/** Which sign-in method found an existing credential on this machine. */
export type DetectedCredentialSource = 'gh' | 'glab' | 'tea' | 'keychain';

export interface DetectedCredential {
	source: DetectedCredentialSource;
	host: string;
	/** The login the CLI is signed in as, when it says. */
	login: string | null;
	/** True when a token could actually be read — a CLI can list a host it is logged out of. */
	hasToken: boolean;
	/** True when the CLI can be re-asked on every use, so rotation follows it. */
	canLink: boolean;
}

/** What a self-hosted server URL turned out to be. */
export interface ServerProbeResult {
	provider: GitHostKind | null;
	/** `forgejo` is reported distinctly so the copy can name it, but it uses the Gitea adapter. */
	flavour: 'github-enterprise' | 'gitlab' | 'gitea' | 'forgejo' | null;
	version: string | null;
	baseUrl: string;
}

export interface DeviceFlowStart {
	flowId: string;
	userCode: string;
	verificationUri: string;
	/** A URI that carries the code itself, so the user does not have to type it. */
	verificationUriComplete: string | null;
	expiresAt: string;
	intervalSeconds: number;
}

export type AuthFlowStatus = 'pending' | 'success' | 'expired' | 'denied' | 'error';

export interface AuthFlowPoll {
	status: AuthFlowStatus;
	accountId: string | null;
	error: string | null;
}

export interface BrowserFlowStart {
	flowId: string;
	authorizeUrl: string;
	redirectUri: string;
}

// ---------------------------------------------------------------------------
// Items — issues and pull requests on the repository
// ---------------------------------------------------------------------------

/** An issue and a pull request are the same kind of thing to the item list. */
export type HostItemKind = 'issue' | 'pull-request';

/**
 * The one state fact the UI is allowed to reason about.
 *
 * Services name their states their own way — GitHub's "closed", GitLab's
 * "merged" and "locked" — and those names are shown verbatim. The category is
 * what decides colour and grouping, so the panel never learns a service's
 * vocabulary.
 */
export type HostItemStateCategory = 'open' | 'closed' | 'merged' | 'draft';

export interface HostItem {
	/** Opaque provider id. Used for API calls, never shown. */
	id: string;
	/**
	 * The identifier a human uses: `123` for issue #123 or pull request !123.
	 * This is what branch names and prompts are built from, so it must survive
	 * a round trip through a filesystem path.
	 */
	identifier: string;
	kind: HostItemKind;
	title: string;
	url: string;
	/** The provider's own state name, shown as-is. */
	state: string;
	stateCategory: HostItemStateCategory;
	labels: string[];
	assignees: string[];
	author: string | null;
	commentCount: number;
	createdAt: string;
	updatedAt: string;
	/** Pull requests only. */
	headBranch?: string;
	/**
	 * The commit the pull request currently points at.
	 *
	 * Carried because a BRANCH name is not a reliable way to read a pull
	 * request's files: a fork's branch does not exist in the base repository,
	 * and a merged pull request's branch is usually deleted. The sha does.
	 */
	headSha?: string;
	baseBranch?: string;
	isDraft?: boolean;
	/**
	 * Pull requests only: the head branch lives in another repository (a
	 * fork). Its branch is only ours to delete when that fork is the one this
	 * project pushes to — see `headRepo`.
	 */
	isCrossRepository?: boolean;
	/**
	 * Pull requests only: `owner/name` of the repository the head branch lives
	 * in, when the service says. Compared with the project's push repository
	 * to tell the user's own fork from a stranger's.
	 */
	headRepo?: string;
	/** Pull requests only: who has been asked to review. */
	reviewers?: string[];
}

/**
 * Where a comment came from.
 *
 * `review-summary` is the body a reviewer wrote when submitting a review, and
 * it lives on a third endpoint with its own edit semantics. It is shown because
 * leaving it out makes Clopen's thread disagree with the provider's — a bot
 * that posts its findings as a review appeared to have vanished — but it is not
 * editable here, and saying so is better than an edit that 404s.
 */
export type CommentSource = 'conversation' | 'review' | 'review-summary';

export interface HostComment {
	id: string;
	author: string;
	body: string;
	createdAt: string;
	url?: string;
	/**
	 * Which conversation this belongs to.
	 *
	 * GitHub keeps review comments on a different endpoint from the discussion
	 * thread, and editing one through the other's URL is a 404. The surface
	 * shows them together, so the origin has to travel with the comment.
	 */
	source: CommentSource;
	/** True when the signed-in user may edit or delete it. */
	canModify: boolean;
	/** File a review comment was left on, when it was left on one. */
	path?: string;
	line?: number | null;
}

/** How a pull request may be merged. */
export type MergeMethod = 'merge' | 'squash' | 'rebase';

export const MERGE_METHOD_LABELS: Record<MergeMethod, string> = {
	merge: 'Create a merge commit',
	squash: 'Squash and merge',
	rebase: 'Rebase and merge'
};

/**
 * Whether this pull request can be merged right now.
 *
 * `mergeable` is deliberately nullable: GitHub computes it asynchronously and
 * answers null while it is still thinking. Rendering null as "cannot merge"
 * would tell the user their branch is broken when it is merely young.
 */
export interface PullRequestMergeability {
	mergeable: boolean | null;
	/** The provider's own word — `clean`, `blocked`, `dirty`, `behind`. */
	state: string;
	/** Methods the repository allows. A repo can disable squash or rebase. */
	allowedMethods: MergeMethod[];
	merged: boolean;
}

/**
 * The local side of a pull request's head branch, read before merging so the
 * dialog only offers the cleanup that this workspace can actually do.
 */
export interface PullRequestLocalState {
	/** A local branch with the head's name exists in this workspace. */
	branchExists: boolean;
	/** It is the branch this workspace has checked out. */
	isCurrent: boolean;
	/**
	 * Its tip is the commit the pull request points at — nothing local would be
	 * lost by deleting it. A squash or rebase merge leaves the branch unmerged
	 * by ancestry, so this, not `git branch -d`, is what makes deletion safe.
	 */
	matchesHead: boolean;
	/** Tracked files have uncommitted changes, which a checkout could refuse. */
	hasChanges: boolean;
}

/** What to tidy up once a pull request has merged. Each is opt-in. */
export interface MergeCleanupOptions {
	/** Delete the head branch on the provider. Never offered for a fork. */
	deleteRemoteBranch: boolean;
	/** Move this workspace onto the base, fast-forward it, delete the local head. */
	cleanUpLocal: boolean;
}

/** One cleanup step's outcome, reported as-is so nothing happens silently. */
export interface MergeCleanupStep {
	label: string;
	status: 'done' | 'skipped' | 'failed';
	detail: string | null;
}

export interface CommitRef {
	hash: string;
	subject: string;
	author: string | null;
	date: string;
	url: string;
	/** The message below the subject line, when the listing carries it. */
	body?: string;
}

/** One commit, opened: the rest of its message and everything it touched. */
export interface CommitDetail {
	commit: CommitRef;
	/** The message below the subject line. Empty for a one-line commit. */
	body: string;
	additions: number;
	deletions: number;
	files: FileChange[];
}

/** One file in a pull request's diff. */
export interface FileChange {
	path: string;
	status: string;
	additions: number;
	deletions: number;
	/** Unified diff. Absent for binary files and for anything over the cap. */
	patch?: string;
	url: string;
	/**
	 * The blob this file's content lives in, at this revision.
	 *
	 * This is what "view the whole file" reads, in preference to a path plus a
	 * ref: a blob id needs no branch to still exist, no repository to be the
	 * one the branch lives in, and no guess about which side of a rename the
	 * path is on. It is the difference between the viewer working on a fork's
	 * pull request and the viewer reporting that the repository is unreachable.
	 */
	sha?: string;
	/** Where the file moved from, when the provider says it was renamed. */
	previousPath?: string;
}

/**
 * A file's text, as much of it as is worth sending.
 *
 * `truncated` exists so a partial file can be SHOWN and labelled instead of
 * refused. "Open it on the web instead" is the viewer admitting it would rather
 * not, and a generated bundle or a big lockfile is exactly the sort of file a
 * reviewer needs a look at rather than a lecture about.
 */
export interface FileContent {
	content: string;
	truncated: boolean;
}

/**
 * Something that HAPPENED to an item, other than a comment.
 *
 * Labels, references, assignments and closures are what turn a thread into a
 * history: "aanfaisal mentioned this in #454" is often the answer to why an
 * issue looks the way it does, and reading only the comments hides it.
 *
 * `kind` is normalised; unknown provider events are dropped rather than
 * rendered as a shrug, because a timeline of "something happened" entries is
 * worse than a shorter honest one.
 */
export type TimelineEventKind =
	| 'labeled'
	| 'unlabeled'
	| 'assigned'
	| 'unassigned'
	| 'renamed'
	| 'referenced'
	| 'cross-referenced'
	| 'closed'
	| 'reopened'
	| 'merged'
	| 'review-requested';

export interface HostItemEvent {
	id: string;
	kind: TimelineEventKind;
	actor: string | null;
	createdAt: string;
	/** Label name, assignee login, new title — whatever the event carries. */
	subject?: string;
	/** The thing referenced, for reference events. */
	referenceTitle?: string;
	referenceUrl?: string;
	referenceIdentifier?: string;
}

export interface HostItemDetail extends HostItem {
	body: string;
	comments: HostComment[];
	/** Non-comment history, newest last, interleaved by the UI. */
	events: HostItemEvent[];
	/** Pull requests only, and only when the provider can merge. */
	mergeability?: PullRequestMergeability;
}

/** One state an item can be moved to, as the provider names it. */
export interface HostItemStateOption {
	value: string;
	label: string;
	category: HostItemStateCategory;
}

export type CheckStatus =
	| 'queued'
	| 'running'
	| 'success'
	| 'failure'
	| 'cancelled'
	| 'skipped'
	| 'unknown';

/** One CI run against a branch. GitHub Actions is the first shape; others fit. */
export interface CheckRun {
	id: string;
	name: string;
	status: CheckStatus;
	url: string;
	headBranch: string | null;
	headSha: string;
	event: string;
	startedAt: string | null;
	finishedAt: string | null;
	/** False when the provider exposes no log endpoint for this run. */
	canFetchLogs: boolean;
}

/** A failing run's logs, already trimmed to something a prompt can carry. */
export interface CheckLogBundle {
	runId: string;
	runName: string;
	text: string;
	truncated: boolean;
}

/** What a provider is actually able to do, so the UI hides what it cannot. */
export interface HostItemCapabilities {
	pullRequests: boolean;
	checks: boolean;
	comments: boolean;
	/** Editing and deleting comments, which not every service permits. */
	editComments: boolean;
	transitions: boolean;
	/** Editing an item's title. */
	editTitle: boolean;
	createPullRequest: boolean;
	createIssue: boolean;
	merge: boolean;
	assign: boolean;
	/** Setting an item's labels. */
	labels: boolean;
	/** Requesting reviewers on a pull request. */
	reviewers: boolean;
	/** Taking a pull request out of draft. */
	readyForReview: boolean;
	/** Deleting a pull request's head branch once it has merged. */
	deleteBranch: boolean;
	/** Commits and per-file diffs for a pull request. */
	diff: boolean;
}

/**
 * How an item's identifier becomes a branch name.
 *
 * `{kind}` → `issue` / `pr`, `{identifier}` → `123`, `{slug}` → the title
 * slugified. Kept as a template rather than a boolean so a team with a naming
 * convention does not have to fight the default.
 */
export const DEFAULT_BRANCH_TEMPLATE = '{kind}/{identifier}-{slug}';

/**
 * What this project does with items, stored per project. Every transition is
 * null by default: moving someone else's ticket is a visible, outward-facing
 * act, and a tool that starts doing it because it was installed is a tool
 * people stop trusting.
 */
export interface RepoBehaviour {
	/** State to move an issue to when it is opened in a worktree. Null = do nothing. */
	transitionOnOpen: string | null;
	/** State to move the item to when a PR is opened for it. Null = do nothing. */
	transitionOnPrOpen: string | null;
	branchTemplate: string;
}

export const DEFAULT_REPO_BEHAVIOUR: RepoBehaviour = {
	transitionOnOpen: null,
	transitionOnPrOpen: null,
	branchTemplate: DEFAULT_BRANCH_TEMPLATE
};

/** Provider-side state filter. Separate from "mine", which is about people. */
export type HostItemState = 'open' | 'closed' | 'all';

export interface HostItemQuery {
	kind: HostItemKind;
	state: HostItemState;
	/** Only items assigned to — or, for pull requests, opened by — the viewer. */
	mineOnly: boolean;
	author?: string;
	labels?: string[];
	/** ISO dates, inclusive, applied to the item's last update. */
	since?: string;
	until?: string;
	search?: string;
	/** 1-based. The list appends rather than replaces for anything above 1. */
	page?: number;
}

/** Remaining API budget, shown in the panel footer rather than discovered by a 403. */
export interface HostRateLimit {
	remaining: number;
	limit: number;
	resetAt: string | null;
}

export interface HostItemPage {
	items: HostItem[];
	rateLimit: HostRateLimit | null;
	/** True when the provider reported another page after this one. */
	hasMore: boolean;
	/**
	 * Provider page to resume from.
	 *
	 * NOT `page + 1`: a filtered page can drain several provider pages, and
	 * guessing would re-request everything the last call already consumed.
	 */
	nextPage: number | null;
}

/** The link between an item and the worktree opened for it. */
export interface HostItemLink {
	itemKind: HostItemKind;
	itemIdentifier: string;
	worktreeId: string | null;
	worktreeName: string | null;
	sessionId: string | null;
	branch: string | null;
	createdAt: string;
}

export interface OpenInWorktreeResult {
	worktreeId: string;
	worktreeName: string;
	sessionId: string;
	branch: string;
	/** The first message, already composed. The client sends it. */
	prompt: string;
	/** Null when no transition was configured, or when one was and it failed. */
	transitionedTo: string | null;
	transitionError: string | null;
	/** True when the clone could not carry ignored files, so deps need installing. */
	needsSetup: boolean;
}

export interface PullRequestDraft {
	title: string;
	body: string;
	base: string;
	head: string;
	isDraft: boolean;
}

/** Everything the PR composer needs to open, resolved server-side in one call. */
export interface PullRequestContext {
	/** Local branch the PR would come from. */
	head: string;
	base: string;
	baseCandidates: string[];
	/** Local branches the PR could come from instead. */
	headCandidates: string[];
	/** False when the branch has never been pushed — the composer offers to. */
	isPushed: boolean;
	/** Where an unpushed branch would go, so the offer can name it. */
	pushRemote: string;
	/** The repository the pull request targets — `home`. */
	baseRepo: string;
	/** The repository the head branch lives in — the fork, in the fork workflow. */
	headRepo: string;
	/** Commits on head that are not on base, newest first. */
	commits: { hash: string; subject: string }[];
	/** An open PR for this branch, when one already exists. */
	existing: HostItem | null;
	/** The item this branch was opened for, when "Open in worktree" made it. */
	linkedItem: HostItemLink | null;
}

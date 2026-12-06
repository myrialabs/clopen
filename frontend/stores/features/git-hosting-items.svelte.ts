/**
 * Issues and pull requests — the item half of the Git panel's host view.
 *
 * Holds what is being LOOKED AT — which list, which filters, which items are
 * open as tabs — and nothing that the server owns. Items are not cached across
 * opens: the service is the truthful answer and a list that is three hours
 * stale is worse than a spinner, especially for a view whose whole point is
 * "what should I work on now".
 *
 * Which repository the items come from is not decided here. It is the
 * project's settled repository in `gitHostingStore` — the same one the panel's
 * header names — and every request leaves it to the server to resolve.
 *
 * The view is provider-agnostic, and so is this file. Anything that reads
 * `provider === 'github'` here would be a bug in the interface, not a feature.
 */

import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import { projectState } from '$frontend/stores/core/projects.svelte';
import { settings } from '$frontend/stores/features/settings.svelte';
import { chatService } from '$frontend/services/chat/chat.service';
import { showPanel } from '$frontend/stores/ui/workspace.svelte';
import { showError, showInfo, showSuccess } from '$frontend/stores/ui/notification.svelte';
import { loadWorktrees, switchToSession } from '$frontend/stores/features/worktrees.svelte';
import { gitHostingStore } from '$frontend/stores/features/git-hosting.svelte';
import { resolveGenerationModel, GENERATION_TIMEOUT_MS } from '$frontend/utils/model-override';
import type { ChatSession } from '$shared/types/database/schema';
import type {
	CheckRun,
	CommitDetail,
	CommitRef,
	FileChange,
	FileContent,
	HostRateLimit,
	MergeCleanupOptions,
	MergeCleanupStep,
	MergeMethod,
	PullRequestContext,
	PullRequestLocalState,
	HostItem,
	HostComment,
	HostItemDetail,
	HostItemKind,
	HostItemState,
	HostItemStateOption
} from '$shared/types/git-hosting';

/** Everything the list can be narrowed by. Empty strings mean "not set". */
export interface ListFilters {
	state: HostItemState;
	mineOnly: boolean;
	author: string;
	labels: string[];
	since: string;
	until: string;
}

export const EMPTY_FILTERS: ListFilters = {
	state: 'open',
	mineOnly: false,
	author: '',
	labels: [],
	since: '',
	until: ''
};

/**
 * Which list you are looking at.
 *
 * Checks used to be a third entry here, listing runs for whatever branch the
 * workspace happened to be on. It is now only a tab of a pull request, where
 * the runs belong to the thing being read rather than to the window behind it.
 */
export type HostItemTab = 'issue' | 'pull-request';

/** Sub-views of one pull request, mirroring what the provider's own UI offers. */
export type DetailTab = 'conversation' | 'commits' | 'checks' | 'files';

/**
 * Opening an item in a worktree clones the project, which on a filesystem
 * without reflink support is a real byte copy of everything the project needs
 * to run. The default 30-second request timeout expired mid-clone, and the
 * server carried on: the worktree appeared, the client never learned its
 * session id, and the user was left with a tree nobody was working in.
 */
const OPEN_IN_WORKTREE_TIMEOUT_MS = 10 * 60 * 1000;

interface HostItemsState {
	/**
	 * True while the Git panel's host view is on screen, so a server-pushed
	 * change knows whether anyone is looking.
	 */
	isActive: boolean;
	/** The workspace project the loaded state belongs to. */
	projectId: string | null;
	/** Items open as tabs beside the list, in the order they were opened. */
	openItems: HostItem[];
	/** Open items assigned to, or opened by, the signed-in account — "For you". */
	forYou: { issues: HostItem[]; pulls: HostItem[] };
	isLoadingForYou: boolean;
	tab: HostItemTab;
	detailTab: DetailTab;
	filters: ListFilters;
	search: string;

	items: HostItem[];
	/** Provider says another page exists. Drives load-on-scroll. */
	hasMore: boolean;
	/** Provider page the next load-more should ask for. */
	nextPage: number;
	isLoadingMore: boolean;
	/**
	 * Generation of the newest list request.
	 *
	 * Typing a filter and clearing it fires two requests, and the first can
	 * answer after the second — leaving the cleared list showing the filtered
	 * result. Every response checks this before writing, so a stale answer is
	 * discarded instead of winning.
	 */
	listGeneration: number;
	labels: string[];
	rateLimit: HostRateLimit | null;
	isLoadingItems: boolean;
	error: string | null;

	selectedId: string | null;
	detail: HostItemDetail | null;
	isLoadingDetail: boolean;
	states: HostItemStateOption[];

	commits: CommitRef[];
	files: FileChange[];
	isLoadingDetailTab: boolean;
	/** Commit the Commits tab is showing, and what it contains. */
	selectedCommit: string | null;
	commitDetail: CommitDetail | null;
	isLoadingCommit: boolean;

	assignees: string[];

	checks: CheckRun[];
	checksBranch: string;
	isLoadingChecks: boolean;

	/** Item id currently being opened in a worktree, so its row can show progress. */
	startingId: string | null;
	/** Run id currently being sent to chat. */
	sendingRunId: string | null;
	isCommenting: boolean;
	isMerging: boolean;
}

const state = $state<HostItemsState>({
	isActive: false,
	projectId: null,
	openItems: [],
	forYou: { issues: [], pulls: [] },
	isLoadingForYou: false,
	tab: 'issue',
	detailTab: 'conversation',
	filters: { ...EMPTY_FILTERS },
	search: '',

	items: [],
	hasMore: false,
	nextPage: 1,
	isLoadingMore: false,
	listGeneration: 0,
	labels: [],
	rateLimit: null,
	isLoadingItems: false,
	error: null,

	selectedId: null,
	detail: null,
	isLoadingDetail: false,
	states: [],

	commits: [],
	files: [],
	isLoadingDetailTab: false,
	selectedCommit: null,
	commitDetail: null,
	isLoadingCommit: false,

	assignees: [],

	checks: [],
	checksBranch: '',
	isLoadingChecks: false,

	startingId: null,
	sendingRunId: null,
	isCommenting: false,
	isMerging: false
});

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function kindOf(tab: HostItemTab): HostItemKind {
	return tab === 'issue' ? 'issue' : 'pull-request';
}

/** Every request carries the project explicitly — see the file header. */
function scope(): { projectId: string } | Record<string, never> {
	return state.projectId ? { projectId: state.projectId } : {};
}

/** True when there is a repository whose items can be read. */
function ready(): boolean {
	return state.projectId !== null && gitHostingStore.hasItems;
}

export const hostItemsStore = {
	get isActive(): boolean {
		return state.isActive;
	},
	get projectId(): string | null {
		return state.projectId;
	},
	get openItems(): HostItem[] {
		return state.openItems;
	},
	get forYou(): { issues: HostItem[]; pulls: HostItem[] } {
		return state.forYou;
	},
	get isLoadingForYou(): boolean {
		return state.isLoadingForYou;
	},
	/** How many open items are waiting on the signed-in account — the hosting tab's badge. */
	get forYouCount(): number {
		return state.forYou.issues.length + state.forYou.pulls.length;
	},
	get tab(): HostItemTab {
		return state.tab;
	},
	get detailTab(): DetailTab {
		return state.detailTab;
	},
	get filters(): ListFilters {
		return state.filters;
	},
	get hasMore(): boolean {
		return state.hasMore;
	},
	get isLoadingMore(): boolean {
		return state.isLoadingMore;
	},
	get labels(): string[] {
		return state.labels;
	},
	/** How many filters are narrowing the list, for the toolbar's badge. */
	get activeFilterCount(): number {
		const f = state.filters;
		// `state` is deliberately absent: Open / Closed / All is which slice you
		// are looking at, and it has its own visible control. Counting it made
		// the badge read "1 filter" for a list nobody had narrowed.
		return [
			f.mineOnly,
			f.author !== '',
			f.labels.length > 0,
			f.since !== '',
			f.until !== ''
		].filter(Boolean).length;
	},
	get search(): string {
		return state.search;
	},
	set search(value: string) {
		state.search = value;
	},
	get items(): HostItem[] {
		return state.items;
	},
	get rateLimit(): HostRateLimit | null {
		return state.rateLimit;
	},
	get isLoadingItems(): boolean {
		return state.isLoadingItems;
	},
	get error(): string | null {
		return state.error;
	},
	get selectedId(): string | null {
		return state.selectedId;
	},
	get detail(): HostItemDetail | null {
		return state.detail;
	},
	get isLoadingDetail(): boolean {
		return state.isLoadingDetail;
	},
	get isLoadingDetailTab(): boolean {
		return state.isLoadingDetailTab;
	},
	get states(): HostItemStateOption[] {
		return state.states;
	},
	get commits(): CommitRef[] {
		return state.commits;
	},
	get files(): FileChange[] {
		return state.files;
	},
	get selectedCommit(): string | null {
		return state.selectedCommit;
	},
	get commitDetail(): CommitDetail | null {
		return state.commitDetail;
	},
	get isLoadingCommit(): boolean {
		return state.isLoadingCommit;
	},
	get assignees(): string[] {
		return state.assignees;
	},
	get checks(): CheckRun[] {
		return state.checks;
	},
	get checksBranch(): string {
		return state.checksBranch;
	},
	get isLoadingChecks(): boolean {
		return state.isLoadingChecks;
	},
	get startingId(): string | null {
		return state.startingId;
	},
	get sendingRunId(): string | null {
		return state.sendingRunId;
	},
	get isCommenting(): boolean {
		return state.isCommenting;
	},
	get isMerging(): boolean {
		return state.isMerging;
	},

	/** Called when the host view is shown. */
	activate(): void {
		state.isActive = true;
		const projectId = projectState.currentProject?.id ?? null;
		if (projectId !== state.projectId) {
			this.reset();
			state.projectId = projectId;
		}
		void this.refresh();
	},

	/** Called when the host view is hidden. Open tabs survive; the next show refreshes them. */
	deactivate(): void {
		state.isActive = false;
	},

	/** Close one item's tab, moving to its neighbour when it was the one on screen. */
	closeItem(id: string): void {
		const index = state.openItems.findIndex((item) => item.id === id);
		if (index < 0) return;
		state.openItems = state.openItems.filter((item) => item.id !== id);
		if (state.selectedId === id) {
			const next = state.openItems[index] ?? state.openItems[index - 1] ?? null;
			void this.select(next);
		}
	},

	closeAllItems(): void {
		state.openItems = [];
		void this.select(null);
	},

	/**
	 * Reload the lists for the repository the project now resolves to.
	 *
	 * Called on show, on a server-side change, and after the repository is
	 * re-pinned. A repository with no readable items clears the lists rather
	 * than asking and failing.
	 */
	async refresh(): Promise<void> {
		if (!ready()) {
			state.items = [];
			state.forYou = { issues: [], pulls: [] };
			return;
		}
		await Promise.all([this.loadItems(), this.loadForYou()]);
	},

	/** The repository changed under the view: its items, labels and tabs do not carry over. */
	repositoryChanged(): void {
		state.selectedId = null;
		state.detail = null;
		state.openItems = [];
		state.labels = [];
		state.assignees = [];
		void this.refresh();
	},

	async setTab(tab: HostItemTab): Promise<void> {
		if (state.tab === tab) return;
		state.tab = tab;
		// Issues and pull requests are different lists. Keeping the old one on
		// screen while the new one loads read as "the switch did nothing", so
		// it is emptied at once and the list shows it is loading.
		state.items = [];
		state.hasMore = false;
		state.error = null;
		state.isLoadingItems = true;
		await this.loadItems();
	},

	async setFilters(next: Partial<ListFilters>): Promise<void> {
		state.filters = { ...state.filters, ...next };
		await this.loadItems();
	},

	async clearFilters(): Promise<void> {
		state.filters = { ...EMPTY_FILTERS };
		state.search = '';
		await this.loadItems();
	},

	/** Labels this repository defines, fetched once per repository. */
	async loadLabels(): Promise<void> {
		if (!ready() || state.labels.length > 0) return;
		try {
			state.labels = (await ws.http('git-hosting:labels', { ...scope() })) as string[];
		} catch (error) {
			debug.warn('git-hosting', 'Could not load labels:', error);
		}
	},

	async loadItems(): Promise<void> {
		await this.fetchPage(1);
	},

	/**
	 * Open issues assigned to the account, and open pull requests it opened or
	 * is assigned — the short list at the top of the host view. Independent
	 * of the main list's filters, so narrowing "All" never hides your own work.
	 */
	async loadForYou(): Promise<void> {
		if (!ready()) {
			state.forYou = { issues: [], pulls: [] };
			return;
		}
		state.isLoadingForYou = true;
		try {
			const ask = (kind: HostItemKind) => ws.http('git-hosting:items', {
				...scope(),
				kind,
				state: 'open',
				mineOnly: true
			}) as Promise<{ items: HostItem[] }>;
			const projectId = state.projectId;
			const [issues, pulls] = await Promise.all([ask('issue'), ask('pull-request')]);
			if (projectId !== state.projectId) return;
			state.forYou = { issues: issues.items.slice(0, 8), pulls: pulls.items.slice(0, 8) };
		} catch (error) {
			debug.warn('git-hosting', 'Could not load the items waiting on you:', error);
			state.forYou = { issues: [], pulls: [] };
		} finally {
			state.isLoadingForYou = false;
		}
	},

	/** Append the next page. Called when the list is scrolled near its end. */
	async loadMore(): Promise<void> {
		if (!state.hasMore || state.isLoadingMore || state.isLoadingItems) return;
		await this.fetchPage(state.nextPage);
	},

	/**
	 * One page of the list.
	 *
	 * Page 1 replaces, anything above appends. Both paths are guarded by a
	 * generation counter: without it a slow first request could land after a
	 * faster second one and overwrite the newer results, which is exactly what
	 * made typing a filter and clearing it leave a partial list on screen.
	 */
	async fetchPage(page: number): Promise<void> {
		// No readable repository: the panel shows what is missing instead, and
		// asking anyway would only produce an error.
		if (!ready()) {
			state.items = [];
			return;
		}

		const generation = ++state.listGeneration;
		if (page === 1) state.isLoadingItems = true;
		else state.isLoadingMore = true;
		state.error = null;

		try {
			const f = state.filters;
			const result = (await ws.http('git-hosting:items', {
				...scope(),
				kind: kindOf(state.tab),
				state: f.state,
				mineOnly: f.mineOnly,
				...(f.author.trim() && { author: f.author.trim() }),
				...(f.labels.length > 0 && { labels: f.labels }),
				...(f.since && { since: f.since }),
				...(f.until && { until: f.until }),
				...(state.search.trim() && { search: state.search.trim() }),
				...(page > 1 && { page })
			})) as {
				items: HostItem[];
				rateLimit: HostRateLimit | null;
				hasMore: boolean;
				nextPage: number | null;
			};

			if (generation !== state.listGeneration) return;

			state.items = page === 1 ? result.items : [...state.items, ...result.items];
			state.rateLimit = result.rateLimit;
			state.hasMore = result.hasMore;
			// The server says where to resume: one filtered page can drain several
			// provider pages, so page + 1 would re-read what we just consumed.
			state.nextPage = result.nextPage ?? page + 1;
		} catch (error) {
			if (generation !== state.listGeneration) return;
			debug.error('git-hosting', 'Failed to list items:', error);
			state.error = messageOf(error);
			if (page === 1) state.items = [];
		} finally {
			if (generation === state.listGeneration) {
				state.isLoadingItems = false;
				state.isLoadingMore = false;
			}
		}
	},

	/**
	 * CI runs for a branch.
	 *
	 * `branch` is explicit for the pull-request Checks tab, which must show the
	 * runs for the PR's HEAD branch — not for whatever branch the workspace
	 * happens to be sitting on, which is what leaving it to the server's default
	 * would do and is almost never the same thing.
	 */
	async loadChecks(branch?: string): Promise<void> {
		if (!ready()) return;

		state.isLoadingChecks = true;
		state.error = null;
		try {
			const result = (await ws.http('git-hosting:checks', {
				...scope(),
				...(branch && { branch })
			})) as {
				branch: string;
				runs: CheckRun[];
			};
			state.checks = result.runs;
			state.checksBranch = result.branch;
		} catch (error) {
			debug.error('git-hosting', 'Failed to load CI runs:', error);
			state.error = messageOf(error);
			state.checks = [];
		} finally {
			state.isLoadingChecks = false;
		}
	},

	async select(item: HostItem | null): Promise<void> {
		if (!item) {
			state.selectedId = null;
			state.detail = null;
			return;
		}

		if (!ready()) return;

		// One tab per item. Re-selecting an open one keeps its place in the
		// strip, and refreshes its copy of the title and state.
		const existing = state.openItems.findIndex((entry) => entry.id === item.id && entry.kind === item.kind);
		state.openItems = existing >= 0
			? state.openItems.map((entry, index) => (index === existing ? item : entry))
			: [...state.openItems, item];

		state.selectedId = item.id;
		state.detail = null;
		state.detailTab = 'conversation';
		state.commits = [];
		state.files = [];
		state.selectedCommit = null;
		state.commitDetail = null;
		state.isLoadingDetail = true;
		try {
			state.detail = (await ws.http('git-hosting:item', {
				...scope(),
				kind: item.kind,
				id: item.id
			})) as HostItemDetail;

			state.states = await this.fetchStates(item.kind);
		} catch (error) {
			debug.error('git-hosting', 'Failed to load the item:', error);
			showError('Could not open item', messageOf(error));
			state.selectedId = null;
			state.openItems = state.openItems.filter((entry) => entry.id !== item.id);
		} finally {
			state.isLoadingDetail = false;
		}
	},

	/** Reload the open item without clearing the pane first. */
	async refreshDetail(): Promise<void> {
		const detail = state.detail;
		if (!detail || !ready()) return;

		try {
			state.detail = (await ws.http('git-hosting:item', {
				...scope(),
				kind: detail.kind,
				id: detail.id
			})) as HostItemDetail;
		} catch (error) {
			debug.warn('git-hosting', 'Could not refresh the open item:', error);
		}
	},

	/**
	 * Sub-views of a pull request, loaded on demand.
	 *
	 * Commits and the file list are each an extra request against a rate limit
	 * shared with everything else here, so they are fetched when their tab is
	 * opened rather than alongside the conversation nobody may scroll past.
	 */
	async setDetailTab(tab: DetailTab): Promise<void> {
		state.detailTab = tab;
		const detail = state.detail;
		if (!detail || !ready() || detail.kind !== 'pull-request') return;

		if (tab === 'checks') {
			await this.loadChecks(detail.headBranch);
			return;
		}
		if (tab === 'commits' && state.commits.length > 0) return;
		if (tab === 'files' && state.files.length > 0) return;
		if (tab !== 'commits' && tab !== 'files') return;

		state.isLoadingDetailTab = true;
		try {
			if (tab === 'commits') {
				state.commits = (await ws.http('git-hosting:pr-commits', {
					...scope(),
					id: detail.id
				})) as CommitRef[];
				// Open the newest one straight away: a list of subjects beside an
				// empty pane makes the reader click before it says anything.
				const newest = state.commits[0];
				if (newest) void this.openCommit(newest.hash);
			} else {
				state.files = (await ws.http('git-hosting:pr-files', {
					...scope(),
					id: detail.id
				})) as FileChange[];
			}
		} catch (error) {
			showError('Could not load that tab', messageOf(error));
		} finally {
			state.isLoadingDetailTab = false;
		}
	},

	/** One commit's message, stats and files. */
	async openCommit(hash: string): Promise<void> {
		if (!ready() || state.selectedCommit === hash) return;

		state.selectedCommit = hash;
		state.commitDetail = null;
		state.isLoadingCommit = true;
		try {
			const result = (await ws.http('git-hosting:commit-detail', {
				...scope(),
				sha: hash
			})) as CommitDetail;
			// A slower answer for a commit the user has since moved off must not
			// overwrite the one they are looking at.
			if (state.selectedCommit !== hash) return;
			state.commitDetail = result;
		} catch (error) {
			if (state.selectedCommit === hash) showError('Could not open that commit', messageOf(error));
		} finally {
			if (state.selectedCommit === hash) state.isLoadingCommit = false;
		}
	},

	// -----------------------------------------------------------------------
	// Comments
	// -----------------------------------------------------------------------

	async comment(body: string): Promise<boolean> {
		const detail = state.detail;
		if (!ready() || !detail || !body.trim()) return false;

		state.isCommenting = true;
		try {
			await ws.http('git-hosting:comment', {
				...scope(),
				kind: detail.kind,
				id: detail.id,
				body: body.trim()
			});
			// Refetch rather than appending locally: the provider decides the id,
			// the timestamp and any rendering it applies to the body.
			await this.refreshDetail();
			return true;
		} catch (error) {
			showError('Comment failed', messageOf(error));
			return false;
		} finally {
			state.isCommenting = false;
		}
	},

	async updateComment(comment: HostComment, body: string): Promise<boolean> {
		if (!ready() || !body.trim()) return false;

		try {
			await ws.http('git-hosting:comment-update', {
				...scope(),
				commentId: comment.id,
				source: comment.source,
				body: body.trim()
			});
			await this.refreshDetail();
			return true;
		} catch (error) {
			showError('Could not save the comment', messageOf(error));
			return false;
		}
	},

	async deleteComment(comment: HostComment): Promise<void> {
		if (!ready()) return;

		try {
			await ws.http('git-hosting:comment-delete', {
				...scope(),
				commentId: comment.id,
				source: comment.source
			});
			await this.refreshDetail();
		} catch (error) {
			showError('Could not delete the comment', messageOf(error));
		}
	},

	// -----------------------------------------------------------------------
	// State, assignees, creation
	// -----------------------------------------------------------------------

	/**
	 * The states a provider offers for one kind.
	 *
	 * Returns rather than stores, because two screens want them for different
	 * kinds at the same time: the detail pane wants them for the item that is
	 * open, and the behaviour form wants the ISSUE states regardless of what is
	 * open. Writing both into one field made the second show the first's.
	 */
	async fetchStates(kind: HostItemKind): Promise<HostItemStateOption[]> {
		if (!ready()) return [];
		try {
			return (await ws.http('git-hosting:states', { ...scope(), kind })) as HostItemStateOption[];
		} catch (error) {
			debug.warn('git-hosting', 'Could not load states:', error);
			return [];
		}
	},

	/** Edit the item's title, its body, or both. */
	async updateItem(patch: { title?: string; body?: string }): Promise<boolean> {
		const detail = state.detail;
		if (!ready() || !detail) return false;

		try {
			await ws.http('git-hosting:update-item', {
				...scope(),
				kind: detail.kind,
				id: detail.id,
				...(patch.title !== undefined && { title: patch.title.trim() }),
				...(patch.body !== undefined && { body: patch.body })
			});
			await this.refreshDetail();
			// The title shows in the list too, so a rename has to reach both.
			if (patch.title !== undefined) await this.loadItems();
			return true;
		} catch (error) {
			showError('Could not save', messageOf(error));
			return false;
		}
	},

	async transition(stateValue: string): Promise<void> {
		const detail = state.detail;
		if (!ready() || !detail) return;

		try {
			await ws.http('git-hosting:transition', {
				...scope(),
				kind: detail.kind,
				id: detail.id,
				state: stateValue
			});
			await this.refreshDetail();
			await this.loadItems();
		} catch (error) {
			showError('Could not change state', messageOf(error));
		}
	},

	/**
	 * One file's full text.
	 *
	 * The blob id travels with the file change and is what the server prefers:
	 * a branch name only resolves while the branch exists in THIS repository,
	 * which is not true of a fork's pull request, a merged one whose branch was
	 * deleted, or a file the pull request removed. The ref is a fallback for
	 * anything that reaches here without a blob.
	 */
	async fetchFileContent(file: { path: string; sha?: string }): Promise<FileContent | null> {
		const detail = state.detail;
		const ref = detail?.headSha || detail?.headBranch;
		if (!ready() || (!ref && !file.sha)) return null;

		try {
			return (await ws.http('git-hosting:file-content', {
				...scope(),
				path: file.path,
				ref: ref ?? 'HEAD',
				...(file.sha && { blobSha: file.sha })
			})) as FileContent;
		} catch (error) {
			throw new Error(messageOf(error));
		}
	},

	/** Candidate assignees for the bound repository. Cached for the session. */
	async loadAssignees(): Promise<void> {
		if (!ready() || state.assignees.length > 0) return;
		try {
			state.assignees = (await ws.http('git-hosting:assignees', { ...scope() })) as string[];
		} catch (error) {
			debug.warn('git-hosting', 'Could not load assignees:', error);
		}
	},

	async setAssignees(logins: string[]): Promise<void> {
		const detail = state.detail;
		if (!ready() || !detail) return;

		try {
			await ws.http('git-hosting:set-assignees', {
				...scope(),
				kind: detail.kind,
				id: detail.id,
				logins
			});
			await this.refreshDetail();
			await this.loadItems();
		} catch (error) {
			showError('Could not change assignees', messageOf(error));
		}
	},

	async setLabels(labels: string[]): Promise<void> {
		const detail = state.detail;
		if (!ready() || !detail) return;

		try {
			await ws.http('git-hosting:set-labels', { ...scope(), kind: detail.kind, id: detail.id, labels });
			await this.refreshDetail();
			await this.loadItems();
		} catch (error) {
			showError('Could not change labels', messageOf(error));
		}
	},

	async setReviewers(logins: string[]): Promise<void> {
		const detail = state.detail;
		if (!ready() || !detail || detail.kind !== 'pull-request') return;

		try {
			await ws.http('git-hosting:set-reviewers', { ...scope(), id: detail.id, logins });
			await this.refreshDetail();
		} catch (error) {
			showError('Could not request reviewers', messageOf(error));
		}
	},

	async createIssue(draft: { title: string; body: string; assignees: string[]; labels: string[] }): Promise<HostItem | null> {
		if (!ready()) return null;

		try {
			const item = (await ws.http('git-hosting:create-issue', {
				...scope(),
				title: draft.title.trim(),
				body: draft.body,
				assignees: draft.assignees,
				labels: draft.labels
			})) as HostItem;

			showSuccess('Issue created', `#${item.identifier} ${item.title}`);
			await this.loadItems();
			await this.select(item);
			return item;
		} catch (error) {
			showError('Could not create the issue', messageOf(error));
			return null;
		}
	},

	// -----------------------------------------------------------------------
	// The two closed loops
	// -----------------------------------------------------------------------

	/**
	 * Open in worktree: worktree, branch, session, and the first message sent.
	 *
	 * The server does the creating and hands back the prompt; the client moves
	 * the workspace into the new session and sends it. Sending from here rather
	 * than from the backend is what keeps one chat pipeline: the optimistic
	 * message, the streaming state and the active session are all owned by the
	 * browser.
	 *
	 * The workspace moves into the new worktree's session: opening an item
	 * means going there.
	 */
	async openInWorktree(item: HostItem): Promise<void> {
		if (!ready() || state.startingId) return;

		state.startingId = item.id;
		try {
			const result = (await ws.http('git-hosting:open-in-worktree', {
				...scope(),
				kind: item.kind,
				id: item.id,
				engine: settings.selectedEngine
			}, OPEN_IN_WORKTREE_TIMEOUT_MS)) as {
				worktreeId: string;
				worktreeName: string;
				sessionId: string;
				branch: string;
				prompt: string;
				transitionedTo: string | null;
				transitionError: string | null;
				needsSetup: boolean;
			};

			// The worktree list must hold the new tree before the workspace is
			// pointed at it, or the switch resolves to a tree the client cannot
			// name and the panels fall back to the main project root.
			await loadWorktrees();

			const { session } = (await ws.http('sessions:get', { id: result.sessionId })) as {
				session: ChatSession;
			};

			showPanel('chat');
			await switchToSession(session);
			await chatService.sendMessage(result.prompt);

			showSuccess(
				`Opened #${item.identifier}`,
				`Worktree "${result.worktreeName}" on branch ${result.branch}`
			);

			if (result.needsSetup) {
				showInfo(
					'Dependencies were not copied',
					'This worktree was cloned without ignored files — run your install command before building.'
				);
			}
			if (result.transitionError) {
				showInfo('State not changed', result.transitionError);
			}
		} catch (error) {
			debug.error('git-hosting', 'Open in worktree failed:', error);
			showError('Could not open it in a worktree', messageOf(error));
		} finally {
			state.startingId = null;
		}
	},

	/**
	 * A failing run's logs, for reading in Clopen.
	 *
	 * Separate from `sendCheckToChat` because they are different intents:
	 * looking at why CI failed, and handing the failure to an agent. The first
	 * should not spend a chat turn.
	 */
	async fetchCheckLogs(run: CheckRun): Promise<{ runName: string; text: string; truncated: boolean } | null> {
		if (!ready()) return null;

		try {
			return (await ws.http('git-hosting:check-logs', {
				...scope(),
				runId: run.id,
				branch: run.headBranch ?? state.checksBranch,
				runUrl: run.url
			})) as { runName: string; text: string; truncated: boolean };
		} catch (error) {
			showError('Could not read the logs', messageOf(error));
			return null;
		}
	},

	/** Push a failing run's logs into the chat as context. */
	async sendCheckToChat(run: CheckRun): Promise<void> {
		if (!ready() || state.sendingRunId) return;

		state.sendingRunId = run.id;
		try {
			const result = (await ws.http('git-hosting:check-logs', {
				...scope(),
				runId: run.id,
				branch: run.headBranch ?? state.checksBranch,
				runUrl: run.url
			})) as { runName: string; prompt: string; truncated: boolean };

			showPanel('chat');
			await chatService.sendMessage(result.prompt);
		} catch (error) {
			debug.error('git-hosting', 'Could not send CI logs to chat:', error);
			showError('Could not read the logs', messageOf(error));
		} finally {
			state.sendingRunId = null;
		}
	},

	// -----------------------------------------------------------------------
	// Pull requests
	// -----------------------------------------------------------------------

	async pullRequestContext(head?: string): Promise<PullRequestContext> {
		return (await ws.http('git-hosting:pr-context', {
			...scope(),
			...(head && { head })
		})) as PullRequestContext;
	},

	/** Push the head branch, and get the context back as it now stands. */
	async pushPullRequestHead(head: string): Promise<PullRequestContext> {
		return (await ws.http('git-hosting:pr-push', { ...scope(), head })) as PullRequestContext;
	},

	/** Draft a title and body. Uses the Git generator model override. */
	async draftPullRequest(base: string, head: string): Promise<{ title: string; body: string }> {
		const { engine, providerSlug, modelId } = resolveGenerationModel(settings.commitGenerator);
		if (!modelId) {
			throw new Error(
				settings.commitGenerator?.useCustomModel
					? 'No model is selected for the Git generator. Choose one in Settings → Models → Commit message.'
					: 'No assistant model is selected. Choose one in Settings → Models.'
			);
		}

		return (await ws.http('git-hosting:pr-draft', {
			...scope(),
			base,
			head,
			engine,
			providerSlug,
			modelId
		}, GENERATION_TIMEOUT_MS)) as { title: string; body: string };
	},

	async createPullRequest(input: {
		title: string;
		body: string;
		base: string;
		head: string;
		isDraft: boolean;
	}): Promise<HostItem> {
		const result = (await ws.http('git-hosting:pr-create', { ...scope(), ...input })) as {
			item: HostItem;
			transitionedTo: string | null;
			transitionError: string | null;
		};

		if (result.transitionError) showInfo('Issue state not changed', result.transitionError);
		await this.refresh();
		return result.item;
	},

	/**
	 * Merge the open pull request. The caller confirms first.
	 *
	 * `commit` is exactly what the dialog showed — an empty description is
	 * sent as empty, so the provider never fills one in unseen. A rebase has
	 * no commit of its own and sends neither.
	 */
	async mergePullRequest(method: MergeMethod, commit?: { title: string; message: string }): Promise<boolean> {
		const detail = state.detail;
		if (!ready() || !detail || state.isMerging) return false;

		state.isMerging = true;
		try {
			await ws.http('git-hosting:pr-merge', {
				...scope(),
				id: detail.id,
				method,
				...(commit && { title: commit.title.trim(), message: commit.message })
			});
			showSuccess('Merged', `#${detail.identifier} ${detail.title}`);
			await this.refreshDetail();
			await this.loadItems();
			return true;
		} catch (error) {
			showError('Could not merge', messageOf(error));
			return false;
		} finally {
			state.isMerging = false;
		}
	},

	/** Take the open draft pull request out of draft. */
	async markReadyForReview(): Promise<boolean> {
		const detail = state.detail;
		if (!ready() || !detail) return false;
		try {
			await ws.http('git-hosting:pr-ready', { ...scope(), id: detail.id });
			showSuccess('Ready for review', `#${detail.identifier} ${detail.title}`);
			await this.refreshDetail();
			await this.loadItems();
			return true;
		} catch (error) {
			showError('Could not mark it ready for review', messageOf(error));
			return false;
		}
	},

	/**
	 * What the merge dialog summarises: the open pull request's commits and
	 * the CI runs on its head. Returned, not stored — the dialog's copy must
	 * not move the Commits or Checks tab out from under the user.
	 */
	async mergeSummary(): Promise<{ commits: CommitRef[]; checks: CheckRun[]; local: PullRequestLocalState | null }> {
		const detail = state.detail;
		if (!ready() || !detail || detail.kind !== 'pull-request') return { commits: [], checks: [], local: null };

		const [commits, checks, local] = await Promise.all([
			state.commits.length > 0
				? Promise.resolve(state.commits)
				: (ws.http('git-hosting:pr-commits', { ...scope(), id: detail.id }) as Promise<CommitRef[]>)
					.catch((error) => {
						debug.warn('git-hosting', 'Could not load commits for the merge summary:', error);
						return [] as CommitRef[];
					}),
			detail.headBranch && gitHostingStore.capabilities?.checks
				? (ws.http('git-hosting:checks', { ...scope(), branch: detail.headBranch }) as Promise<{ runs: CheckRun[] }>)
					.then((result) => result.runs.filter((run) => !detail.headSha || run.headSha === detail.headSha))
					.catch((error) => {
						debug.warn('git-hosting', 'Could not load checks for the merge summary:', error);
						return [] as CheckRun[];
					})
				: Promise.resolve([] as CheckRun[]),
			detail.headBranch
				? ws.http('git-hosting:pr-local-state', {
					...scope(),
					head: detail.headBranch,
					...(detail.headSha && { headSha: detail.headSha })
				}).catch((error) => {
					debug.warn('git-hosting', 'Could not read the local branch for the merge summary:', error);
					return null;
				})
				: Promise.resolve(null)
		]);
		return { commits, checks, local };
	},

	/** Tidy up after a merge. Each step reports back, including the skipped ones. */
	async cleanUpAfterMerge(id: string, options: MergeCleanupOptions): Promise<MergeCleanupStep[]> {
		if (!ready()) return [];
		try {
			const result = await ws.http('git-hosting:pr-cleanup', { ...scope(), id, ...options });
			return result.steps;
		} catch (error) {
			return [{ label: 'Clean up', status: 'failed', detail: messageOf(error) }];
		}
	},

	/** Called by the `git-hosting:changed` event, and after a project switch. */
	invalidate(): void {
		if (!state.isActive) return;
		void this.refresh();
	},

	reset(): void {
		state.projectId = null;
		state.openItems = [];
		state.forYou = { issues: [], pulls: [] };
		state.items = [];
		state.checks = [];
		state.commits = [];
		state.files = [];
		state.selectedCommit = null;
		state.commitDetail = null;
		state.assignees = [];
		state.labels = [];
		state.selectedId = null;
		state.detail = null;
		state.error = null;
	}
};

let eventsBound = false;

/**
 * Subscribe to server-side changes.
 *
 * Guarded like the worktree events it sits next to: this runs on every project
 * switch, and a second subscription would refetch the lists twice for
 * every change.
 */
export function initHostItemsEvents(): void {
	if (eventsBound) return;
	eventsBound = true;

	ws.on('git-hosting:changed', (payload) => {
		if (payload.projectId !== hostItemsStore.projectId) return;
		hostItemsStore.invalidate();
	});
}

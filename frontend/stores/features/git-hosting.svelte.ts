/**
 * Git hosting, as the Git panel sees it: the remotes and the service each is
 * on, the accounts, and the ONE repository the project looks at — `home`
 * (where issues and pull requests live) and `push` (where branches go; a fork
 * in the fork workflow). Plus the network-bound state hung off it: CI per
 * commit, open pull requests per branch, and the current branch's runs.
 *
 * Follows the WORKSPACE project, and the repository comes from the server
 * already settled (`git-hosting:context`). Nothing here picks an account or a
 * repository on its own — that is what made the item list and the panel
 * header name two different repositories. Choosing by hand is a pin, stored
 * server-side, and every surface sees it at once.
 */

import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import { projectState } from '$frontend/stores/core/projects.svelte';
import { showError } from '$frontend/stores/ui/notification.svelte';
import type {
	CheckRun,
	CommitCiStatus,
	GitHostingContext,
	GitHostingProblem,
	GitHostKind,
	HostAccount,
	HostItem,
	HostItemCapabilities,
	HostItemDetail,
	HostLinks,
	HostRemote,
	HostRepoContext,
	HostRepoPin,
	RepoBehaviour
} from '$shared/types/git-hosting';
import { buildContextDocument, type ContextDocument } from '$shared/utils/context-document';

/** How each service is named in copy, before any account says otherwise. */
export const HOST_NAMES: Record<GitHostKind, string> = {
	github: 'GitHub',
	gitlab: 'GitLab',
	gitea: 'Gitea',
	bitbucket: 'Bitbucket'
};

/** What a pull request is called on each service — GitLab's are merge requests. */
export const PR_NOUN: Record<GitHostKind, { short: string; long: string }> = {
	github: { short: 'PR', long: 'pull request' },
	gitlab: { short: 'MR', long: 'merge request' },
	gitea: { short: 'PR', long: 'pull request' },
	bitbucket: { short: 'PR', long: 'pull request' }
};

/** Link kinds that point into the repository branches are pushed to, not the one items live in. */
const PUSH_LINKS: ReadonlySet<keyof HostLinks> = new Set(['commit', 'branch', 'file', 'fileLine', 'compare']);

interface GitHostingState {
	projectId: string | null;
	context: GitHostingContext | null;
	isLoading: boolean;
	/** Bumped per load; a slower answer for an earlier project must not win. */
	generation: number;
	ci: Record<string, CommitCiStatus>;
	/** Open pull requests by head branch, for the branch badges. */
	branchPrs: Record<string, HostItem>;
	branchPrsLoadedFor: string | null;
	/** CI for the branch the workspace is on. */
	currentChecks: { branch: string; runs: CheckRun[] } | null;
	/**
	 * Something outside the Git panel (the command palette) asked it to do
	 * something. A counter per intent, so asking twice reacts twice.
	 */
	intents: Record<GitHostingIntent, number>;
}

/** What the command palette can ask the Git panel to do. */
export type GitHostingIntent = 'publish' | 'open-pr' | 'show-host';

const state = $state<GitHostingState>({
	projectId: null,
	context: null,
	isLoading: false,
	generation: 0,
	ci: {},
	branchPrs: {},
	branchPrsLoadedFor: null,
	currentChecks: null,
	intents: { publish: 0, 'open-pr': 0, 'show-host': 0 }
});

/** CI lookups already in flight, so a scroll does not ask twice for one commit. */
const ciInFlight = new Set<string>();

function fill(template: string, values: Record<string, string>): string {
	return template.replace(/\{(\w+)\}/g, (_, key: string) => {
		const value = values[key];
		if (value === undefined) return '';
		// A path keeps its slashes; every other value is one URL segment.
		return key === 'path' ? value.split('/').map(encodeURIComponent).join('/') : encodeURIComponent(value);
	});
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export const gitHostingStore = {
	get context(): GitHostingContext | null {
		return state.context;
	},
	get isLoading(): boolean {
		return state.isLoading;
	},
	get accounts(): HostAccount[] {
		return state.context?.accounts ?? [];
	},
	get remotes(): HostRemote[] {
		return state.context?.remotes ?? [];
	},

	/** The settled repository: home, push, pin, behaviour. Null when no remote is on a known service. */
	get repo(): HostRepoContext | null {
		return state.context?.repo ?? null;
	},
	get problem(): GitHostingProblem | null {
		return state.context?.problem ?? null;
	},

	/** The account `home` is read through, when one is connected. */
	get account(): HostAccount | null {
		return this.repo?.account ?? null;
	},

	/** The service the repository is on — known even with no account connected. */
	get provider(): GitHostKind | null {
		return this.repo?.home.provider ?? null;
	},

	/** "GitHub", "GitLab" — the label the Git panel's host view carries. */
	get providerName(): string | null {
		const provider = this.provider;
		return provider ? HOST_NAMES[provider] : null;
	},

	get prNoun(): { short: string; long: string } {
		const provider = this.provider;
		return provider ? PR_NOUN[provider] : PR_NOUN.github;
	},

	/** What the service can do with issues and pull requests. Null when Clopen has no adapter for them. */
	get capabilities(): HostItemCapabilities | null {
		return this.repo?.capabilities ?? null;
	},

	/** True when issues and pull requests can be read right now: an adapter, an account, a working sign-in. */
	get hasItems(): boolean {
		const repo = this.repo;
		return !!repo?.capabilities && !!repo.account && this.problem === null;
	},

	/** The login items are read as — what the user may edit is decided against it. */
	get viewer(): string | null {
		return this.account?.login ?? null;
	},

	get ci(): Record<string, CommitCiStatus> {
		return state.ci;
	},
	get branchPrs(): Record<string, HostItem> {
		return state.branchPrs;
	},
	get currentChecks(): { branch: string; runs: CheckRun[] } | null {
		return state.currentChecks;
	},

	/**
	 * A web link into the repository. Commits, branches, files and compares
	 * point at `push` — where the branches are — and the repository page and a
	 * new pull request at `home`. Null when there is no link to make.
	 */
	link(kind: keyof HostLinks, values: Record<string, string> = {}): string | null {
		const repo = this.repo;
		if (!repo) return null;
		const links = PUSH_LINKS.has(kind) ? repo.push.links : repo.home.links;
		if (!links) return null;
		if (kind === 'file') {
			const base = fill(links.file, values);
			return values.line ? base + fill(links.fileLine, values) : base;
		}
		if (kind === 'newPullRequest' && repo.isFork && values.head) {
			// From a fork the head is named with its owner, or the service looks
			// for the branch in the parent.
			const owner = repo.push.locator.split('/')[0] ?? '';
			return fill(links.newPullRequest, { ...values, head: `${owner}:${values.head}` });
		}
		return fill(links[kind], values);
	},

	/** Accounts able to create repositories, for Publish and Add Remote. */
	get publishAccounts(): HostAccount[] {
		return this.accounts.filter((account) => account.status !== 'needs_auth');
	},

	/**
	 * `force` asks again; `fresh` also skips the server's few-second cache —
	 * for when the remotes themselves just changed.
	 */
	async load(options: { force?: boolean; fresh?: boolean } = {}): Promise<void> {
		const projectId = projectState.currentProject?.id ?? null;
		if (!projectId) {
			this.reset();
			return;
		}
		if (projectId !== state.projectId) {
			this.reset();
			state.projectId = projectId;
		} else if (state.context && !options.force) {
			return;
		}

		const generation = ++state.generation;
		state.isLoading = true;
		try {
			const context = await ws.http('git-hosting:context', { projectId, ...(options.fresh && { fresh: true }) });
			if (generation !== state.generation) return;
			state.context = context;
		} catch (error) {
			if (generation !== state.generation) return;
			debug.warn('git-hosting', 'Could not load the hosting context:', error);
			state.context = null;
		} finally {
			if (generation === state.generation) state.isLoading = false;
		}
	},

	/** Choose the account and/or repository by hand. Null returns the project to its remotes. */
	async pin(pin: HostRepoPin | null): Promise<boolean> {
		const projectId = state.projectId;
		if (!projectId) return false;
		try {
			await ws.http('git-hosting:pin-repo', {
				projectId,
				accountId: pin?.accountId ?? null,
				locator: pin?.locator?.trim() || null
			});
			await this.load({ force: true });
			state.branchPrsLoadedFor = null;
			state.ci = {};
			return true;
		} catch (error) {
			showError('Could not change the repository', messageOf(error));
			return false;
		}
	},

	async setBehaviour(behaviour: RepoBehaviour): Promise<void> {
		const projectId = state.projectId;
		if (!projectId) return;
		try {
			await ws.http('git-hosting:set-behaviour', { projectId, behaviour });
			await this.load({ force: true });
		} catch (error) {
			showError('Could not save settings', messageOf(error));
		}
	},

	/**
	 * CI state for the commits on screen. Asked in one batch, and only for the
	 * ones not already known — a finished commit's CI never changes.
	 */
	async loadCi(shas: string[]): Promise<void> {
		const projectId = state.projectId;
		if (!projectId || !this.repo?.home.accountId) return;
		const wanted = shas.filter((sha) => {
			const known = state.ci[sha];
			return !ciInFlight.has(sha) && (!known || known.state === 'pending');
		}).slice(0, 60);
		if (wanted.length === 0) return;

		for (const sha of wanted) ciInFlight.add(sha);
		try {
			const statuses = await ws.http('git-hosting:commit-statuses', { projectId, shas: wanted });
			if (projectId !== state.projectId) return;
			const next = { ...state.ci };
			for (const status of statuses) next[status.sha] = status;
			state.ci = next;
		} catch (error) {
			debug.warn('git-hosting', 'Could not load commit statuses:', error);
		} finally {
			for (const sha of wanted) ciInFlight.delete(sha);
		}
	},

	/**
	 * Open pull requests by head branch — one list call, so every branch row
	 * can say "#123" without a request each.
	 *
	 * A local branch only matches a pull request whose head lives where this
	 * project pushes: in the fork workflow that is a cross-repository one, and
	 * otherwise it is not — a stranger's fork with a `main` branch must not
	 * badge the local `main`.
	 */
	async loadBranchPrs(options: { force?: boolean } = {}): Promise<void> {
		const projectId = state.projectId;
		const repo = this.repo;
		if (!projectId || !repo || !this.hasItems) {
			state.branchPrs = {};
			return;
		}
		const key = `${projectId}:${repo.home.locator}:${repo.push.locator}`;
		if (!options.force && state.branchPrsLoadedFor === key) return;
		try {
			const page = await ws.http('git-hosting:items', {
				projectId,
				kind: 'pull-request',
				state: 'open',
				mineOnly: false
			});
			if (projectId !== state.projectId) return;
			const map: Record<string, HostItem> = {};
			for (const item of page.items) {
				if (!item.headBranch || map[item.headBranch]) continue;
				// Unknown (a listing that carries no repositories) is let through.
				if (item.isCrossRepository !== undefined && item.isCrossRepository !== repo.isFork) continue;
				map[item.headBranch] = item;
			}
			state.branchPrs = map;
			state.branchPrsLoadedFor = key;
		} catch (error) {
			// A token without access, or an outage: the badges are a nicety, and
			// their absence says nothing wrong.
			debug.warn('git-hosting', 'Could not load open pull requests:', error);
			state.branchPrs = {};
			state.branchPrsLoadedFor = key;
		}
	},

	/** CI runs for the branch the workspace is on, for the "this branch" card. */
	async loadCurrentChecks(branch: string | null | undefined): Promise<void> {
		const projectId = state.projectId;
		if (!projectId || !this.capabilities?.checks || !this.repo?.account || !branch) {
			state.currentChecks = null;
			return;
		}
		try {
			const result = await ws.http('git-hosting:checks', { projectId, branch });
			if (projectId !== state.projectId) return;
			state.currentChecks = { branch: result.branch, runs: result.runs };
		} catch {
			state.currentChecks = null;
		}
	},

	/**
	 * Issues and pull requests matching what was typed after `@`, for the chat
	 * composer. Both kinds, open first, numbers matched exactly before titles.
	 */
	async searchItems(query: string): Promise<HostItem[]> {
		const projectId = state.projectId;
		if (!projectId || !this.hasItems) return [];
		const search = query.trim();
		const ask = (kind: 'issue' | 'pull-request') => ws.http('git-hosting:items', {
			projectId,
			kind,
			state: search ? 'all' : 'open',
			mineOnly: false,
			...(search && !/^\d+$/.test(search) && { search })
		}).then((page) => page.items).catch(() => [] as HostItem[]);
		const [issues, pulls] = await Promise.all([ask('issue'), ask('pull-request')]);
		const all = [...pulls, ...issues];
		const exact = /^\d+$/.test(search) ? all.filter((item) => item.identifier.startsWith(search)) : all;
		return exact
			.sort((a, b) => (a.stateCategory === 'open' ? 0 : 1) - (b.stateCategory === 'open' ? 0 : 1) || b.updatedAt.localeCompare(a.updatedAt))
			.slice(0, 8);
	},

	/**
	 * One item as the context document an `@` mention attaches: what it is,
	 * where it lives, its description and the whole discussion. Saved as a
	 * file for the engine, so the thread is not cut to fit a prompt.
	 */
	async itemDocument(item: HostItem): Promise<ContextDocument | null> {
		const projectId = state.projectId;
		if (!projectId || !this.hasItems) return null;
		const detail = (await ws.http('git-hosting:item', {
			projectId,
			kind: item.kind,
			id: item.id
		})) as HostItemDetail;

		const noun = item.kind === 'pull-request' ? this.prNoun.long : 'issue';
		const discussion = detail.comments
			.map((comment) => `### ${comment.author} · ${comment.createdAt.slice(0, 10)}${comment.path ? ` · ${comment.path}` : ''}\n\n${comment.body.trim()}`)
			.join('\n\n');
		return buildContextDocument({
			kind: 'git-item',
			label: `#${detail.identifier} ${detail.title}`,
			detail: `${noun} · ${detail.state}`,
			facts: [
				['Repository', this.repo?.home.locator ?? null],
				['URL', detail.url],
				['State', detail.state],
				['Author', detail.author],
				['Branch', detail.headBranch ? `${detail.headBranch} → ${detail.baseBranch ?? ''}` : null],
				['Labels', detail.labels.join(', ')],
				['Assignees', detail.assignees.join(', ')]
			],
			sections: [
				{ title: 'Description', body: detail.body.trim() || '_No description._' },
				...(discussion ? [{ title: `Discussion (${detail.comments.length})`, body: discussion }] : [])
			]
		});
	},

	get intents(): Record<GitHostingIntent, number> {
		return state.intents;
	},

	/** Ask the Git panel to do something; it watches `intents`. */
	request(intent: GitHostingIntent): void {
		state.intents = { ...state.intents, [intent]: state.intents[intent] + 1 };
	},

	reset(): void {
		state.projectId = null;
		state.context = null;
		state.ci = {};
		state.branchPrs = {};
		state.branchPrsLoadedFor = null;
		state.currentChecks = null;
		state.generation += 1;
	}
};

let eventsBound = false;

/** Re-settle the repository whenever an account changes anywhere, or the project's pin does. */
export function initGitHostingEvents(): void {
	if (eventsBound) return;
	eventsBound = true;
	ws.on('integrations:changed', () => {
		void gitHostingStore.load({ force: true }).then(() => gitHostingStore.loadBranchPrs({ force: true }));
	});
	// Opening, merging or closing a pull request changes which branch has one,
	// and a pin or behaviour change changes the repository itself.
	ws.on('git-hosting:changed', (payload) => {
		if (payload.projectId !== state.projectId) return;
		void gitHostingStore.load({ force: true }).then(() => {
			if (state.branchPrsLoadedFor !== null) void gitHostingStore.loadBranchPrs({ force: true });
		});
	});
}

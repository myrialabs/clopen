/**
 * Which repository a project looks at — the ONE answer.
 *
 * Every surface that needs "the repository" asks here: the Git panel's host
 * view and its links, the branch badges and CI, the issue and pull request
 * routes, `@` mentions. There used to be two answers — one read live from the
 * remotes for the Git panel, one detected once and stored per account for the
 * issue list — and changing a remote made them disagree.
 *
 * Resolution, in order:
 *
 *   1. Read the remotes. An SSH alias (`git@github-work:…`) is resolved to the
 *      host ssh would really connect to, so two-account setups are recognised.
 *   2. Match each remote to a connected account (host, then owner — see
 *      `accounts.ts`). A remote on a known cloud service with no account still
 *      gets its provider and public links.
 *   3. Settle `home` and `push`. With both `origin` and `upstream` on one
 *      service, or with an `origin` the service reports is a fork, the project
 *      is in the fork workflow: issues and pull requests live in the parent
 *      (`home`), branches go to the fork (`push`). Otherwise both are the
 *      first hosted remote, `origin` first.
 *   4. Apply the pin. A pinned account reads every repository on its host; a
 *      pinned repository replaces `home`.
 *
 * Only the pin is stored. Everything else is derived on every call, cached for
 * a few seconds so a burst of item requests runs `git remote` once.
 */

import { gitService } from '$backend/git/git-service';
import type {
	GitHostingContext,
	GitHostingProblem,
	GitHostKind,
	HostAccount,
	HostItemCapabilities,
	HostLinks,
	HostRemote,
	HostRepoContext,
	HostRepoPin,
	HostRepoRef,
	RepoBehaviour
} from '$shared/types/git-hosting';
import { onAccountsChanged } from '$backend/integrations';
import { debug } from '$shared/utils/logger';
import { accountForRemote, hostAccountById, hostAccounts, type HostAccountRef } from './accounts';
import { readBinding } from './bindings';
import { credentialsForUse } from './credentials';
import { cloudHostKind, getHostAdapter } from './registry';
import { isSshRemote, resolveSshHost, withHost } from './ssh-alias';
import { isValidLocator, parseRemoteUrl, withoutUserInfo } from './urls';
import { toHostAccount } from './host-account';

const REMOTE_RANK = (name: string) => (name === 'origin' ? 0 : name === 'upstream' ? 1 : 2);

/** `owner/name` off a URL for a service no account serves — enough for web links. */
function bareLocator(path: string): string | null {
	const parts = path.split('/').filter(Boolean);
	return parts.length >= 2 ? parts.join('/') : null;
}

// ---------------------------------------------------------------------------
// Remotes
// ---------------------------------------------------------------------------

/**
 * A remote's URL with an SSH alias replaced by the host behind it.
 *
 * Only asked about hosts nothing else recognises: a host an account points at,
 * or a cloud service's, is already the real one and costs no `ssh -G`.
 */
export async function canonicalRemoteUrl(url: string, projectId: string | null): Promise<string> {
	if (!isSshRemote(url)) return url;
	const parsed = parseRemoteUrl(url);
	if (!parsed) return url;
	if (cloudHostKind(parsed.host)) return url;
	if (hostAccounts(projectId).some((ref) => ref.host === parsed.host)) return url;
	const real = await resolveSshHost(parsed.host);
	return real === parsed.host ? url : withHost(url, real);
}

/** Every remote, matched against the connected accounts. `origin` first, then `upstream`. */
export async function readRemotes(projectId: string, root: string): Promise<HostRemote[]> {
	let remotes: { name: string; fetchUrl: string; pushUrl: string }[] = [];
	try {
		remotes = await gitService.getRemotes(root);
	} catch {
		remotes = [];
	}

	const sorted = [...remotes].sort((a, b) => REMOTE_RANK(a.name) - REMOTE_RANK(b.name));
	return Promise.all(sorted.map(async (remote): Promise<HostRemote> => {
		const url = remote.pushUrl || remote.fetchUrl;
		const [canonical, defaultBranch] = await Promise.all([
			canonicalRemoteUrl(url, projectId),
			gitService.getDefaultBranch(root, remote.name).catch(() => null)
		]);
		const parsed = parseRemoteUrl(canonical);
		const found = accountForRemote(canonical, projectId, { strict: false });
		// A path that is not a plain repository name is never sent to a service.
		const match = found && isValidLocator(found.locator) ? found : null;
		if (match) {
			return {
				name: remote.name,
				url,
				host: parsed?.host ?? null,
				provider: match.ref.provider,
				locator: match.locator,
				accountId: match.ref.account.id,
				links: match.ref.adapter.links(match.ref.credentials, match.locator),
				defaultBranch
			};
		}
		const provider = parsed ? cloudHostKind(parsed.host) : null;
		const bare = parsed && provider ? bareLocator(parsed.path) : null;
		const locator = bare && isValidLocator(bare) ? bare : null;
		return {
			name: remote.name,
			url,
			host: parsed?.host ?? null,
			provider,
			locator,
			accountId: null,
			links: provider && locator ? publicLinks(provider, locator) : null,
			defaultBranch
		};
	}));
}

/** Links that need no account: a public page works signed in or not. Not for Gitea, which has no public host. */
function publicLinks(provider: GitHostKind, locator: string): HostLinks | null {
	const adapter = getHostAdapter(provider);
	return adapter && provider !== 'gitea' ? adapter.links({}, locator) : null;
}

/**
 * Where a project's repository can be opened and what to copy for it.
 *
 * The first remote with an address, `origin` first — the repository this copy
 * was cloned from, even when that is a fork. `webUrl` is null when no page is
 * known: an SSH remote on a server no account answers for. A token embedded
 * in an https remote is never part of either address.
 */
export function repositoryAddress(remotes: HostRemote[]): { webUrl: string | null; url: string } | null {
	const remote = remotes.find((entry) => entry.host);
	if (!remote) return null;
	const isHttp = /^https?:\/\//i.test(remote.url);
	const url = isHttp ? withoutUserInfo(remote.url) : remote.url;
	const webUrl = remote.links?.repo ?? (isHttp ? url.replace(/\/+$/, '').replace(/\.git$/, '') : null);
	return { webUrl, url };
}

// ---------------------------------------------------------------------------
// Forks
// ---------------------------------------------------------------------------

const PARENT_TTL_MS = 10 * 60 * 1000;
const PARENT_FAILURE_TTL_MS = 2 * 60 * 1000;
/**
 * How long the context waits for the service's answer. Past it, the remotes
 * alone decide this time and the answer lands in the cache for the next call
 * — a slow service must not hold the Git panel's host view hostage.
 */
const PARENT_WAIT_MS = 3_000;
const parents = new Map<string, { parent: string | null; at: number; failed: boolean }>();
const parentLookups = new Map<string, Promise<string | null>>();

/**
 * The repository `locator` was forked from, as the service reports it.
 *
 * Only asked when the remotes alone do not show a fork (no `upstream`), and
 * cached: a repository does not stop being a fork, and a failure is retried
 * after a short while rather than on every call.
 */
async function parentOf(accountId: string, locator: string): Promise<string | null> {
	const key = `${accountId}:${locator}`;
	const cached = parents.get(key);
	if (cached && Date.now() - cached.at < (cached.failed ? PARENT_FAILURE_TTL_MS : PARENT_TTL_MS)) return cached.parent;

	const ref = hostAccountById(accountId);
	if (!ref) return null;

	let lookup = parentLookups.get(key);
	if (!lookup) {
		lookup = (async () => {
			try {
				const repo = await ref.adapter.getRepo(await credentialsForUse(ref.account), locator);
				parents.set(key, { parent: repo.parentFullName, at: Date.now(), failed: false });
				return repo.parentFullName;
			} catch (error) {
				debug.warn('git-hosting', `Could not read whether ${locator} is a fork:`, error);
				parents.set(key, { parent: null, at: Date.now(), failed: true });
				return null;
			} finally {
				parentLookups.delete(key);
			}
		})();
		parentLookups.set(key, lookup);
	}
	return Promise.race([lookup, Bun.sleep(PARENT_WAIT_MS).then(() => cached?.parent ?? null)]);
}

// ---------------------------------------------------------------------------
// Settling — pure, so every scenario is a unit test
// ---------------------------------------------------------------------------

export interface SettleInput {
	/** Matched remotes, `origin` first. */
	remotes: HostRemote[];
	accounts: HostAccount[];
	pin: HostRepoPin | null;
	behaviour: RepoBehaviour;
	/** The parent of the `origin` repository, when the service says it is a fork. */
	originParent: string | null;
	capabilitiesOf: (provider: GitHostKind) => HostItemCapabilities | null;
	/** Links for a repository no remote names, through an account when there is one. */
	linksFor: (provider: GitHostKind, locator: string, accountId: string | null) => HostLinks | null;
}

function refOf(remote: HostRemote): HostRepoRef {
	return {
		remote: remote.name,
		provider: remote.provider!,
		host: remote.host!,
		locator: remote.locator!,
		accountId: remote.accountId,
		links: remote.links,
		defaultBranch: remote.defaultBranch
	};
}

/** A repository on the same service as `like`, addressed by locator — a remote's when one points at it. */
function refFor(locator: string, like: HostRepoRef, remotes: HostRemote[], input: SettleInput): HostRepoRef {
	const remote = remotes.find((entry) => entry.locator === locator && entry.host === like.host);
	if (remote) return refOf(remote);
	return {
		remote: null,
		provider: like.provider,
		host: like.host,
		locator,
		accountId: like.accountId,
		links: input.linksFor(like.provider, locator, like.accountId),
		defaultBranch: null
	};
}

export function settleRepo(input: SettleInput): { repo: HostRepoContext | null; problem: GitHostingProblem | null } {
	const hosted = input.remotes.filter((remote) => remote.provider && remote.host && remote.locator);
	if (hosted.length === 0) return { repo: null, problem: null };

	const origin = hosted.find((remote) => remote.name === 'origin') ?? null;
	const upstream = hosted.find((remote) => remote.name === 'upstream') ?? null;
	const sameService = (a: HostRemote, b: HostRemote) => a.provider === b.provider && a.host === b.host;

	let home: HostRepoRef;
	let push: HostRepoRef;
	if (origin && upstream && sameService(origin, upstream) && origin.locator !== upstream.locator) {
		// The layout every contributor guide (and `gh repo fork`) sets up.
		push = refOf(origin);
		home = refOf(upstream);
	} else if (origin && input.originParent && input.originParent !== origin.locator) {
		push = refOf(origin);
		home = refFor(input.originParent, push, hosted, input);
	} else {
		const primary = hosted.find((remote) => remote.accountId) ?? hosted[0]!;
		home = refOf(primary);
		push = home;
	}

	// The pin. An account chosen by hand reads every repository on its host —
	// choosing "my work account" and then having the fork read through the
	// personal one would be the opposite of what was asked.
	const pin = input.pin;
	const pinnedAccount = pin?.accountId ? input.accounts.find((account) => account.accountId === pin.accountId) ?? null : null;
	if (pin?.locator && isValidLocator(pin.locator) && pin.locator !== home.locator) {
		home = refFor(pin.locator, home, hosted, input);
	}
	if (pinnedAccount) {
		const take = (ref: HostRepoRef): HostRepoRef => ref.host === pinnedAccount.host && ref.provider === pinnedAccount.provider
			? { ...ref, accountId: pinnedAccount.accountId, links: ref.links ?? input.linksFor(ref.provider, ref.locator, pinnedAccount.accountId) }
			: ref;
		const samePush = push === home;
		home = take(home);
		push = samePush ? home : take(push);
	}

	const account = home.accountId ? input.accounts.find((entry) => entry.accountId === home.accountId) ?? null : null;
	const candidates = [...new Set(hosted.map((remote) => remote.locator!))];
	// Pinned only when the pin changed something: an account pinned on another
	// host, or one that is gone, leaves the repository as the remotes give it.
	const isPinned = (pinnedAccount !== null && home.accountId === pinnedAccount.accountId)
		|| Boolean(pin?.locator && pin.locator === home.locator);

	const repo: HostRepoContext = {
		home,
		push,
		isFork: push.locator !== home.locator,
		source: isPinned ? 'pinned' : 'detected',
		pin: input.pin,
		account,
		capabilities: input.capabilitiesOf(home.provider),
		behaviour: input.behaviour,
		candidates
	};

	let problem: GitHostingProblem | null = null;
	if (!account) {
		problem = { kind: 'connect', provider: home.provider, host: home.host };
	} else if (account.status === 'needs_auth') {
		problem = { kind: 'sign-in', provider: account.provider, accountId: account.accountId, detail: account.statusDetail };
	}

	return { repo, problem };
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

const CONTEXT_TTL_MS = 4_000;
const contexts = new Map<string, { value: Promise<GitHostingContext>; at: number }>();

onAccountsChanged(() => {
	contexts.clear();
	parents.clear();
});

/** Forget a project's cached context — after a pin, a remote change, or a publish. */
export function forgetRepoContext(projectId?: string): void {
	if (!projectId) {
		contexts.clear();
		return;
	}
	for (const key of contexts.keys()) {
		if (key.startsWith(`${projectId}:`)) contexts.delete(key);
	}
}

/** Remotes, accounts and the settled repository for one project. */
export async function loadGitHostingContext(
	projectId: string,
	root: string,
	options: { fresh?: boolean } = {}
): Promise<GitHostingContext> {
	const key = `${projectId}:${root}`;
	const cached = contexts.get(key);
	if (!options.fresh && cached && Date.now() - cached.at < CONTEXT_TTL_MS) return cached.value;

	const value = buildContext(projectId, root);
	contexts.set(key, { value, at: Date.now() });
	value.catch(() => contexts.delete(key));
	return value;
}

async function buildContext(projectId: string, root: string): Promise<GitHostingContext> {
	const refs = hostAccounts(projectId);
	const accounts = refs.map(toHostAccount);
	const remotes = await readRemotes(projectId, root);
	const { pin, behaviour } = readBinding(projectId);

	// The service is only asked about a fork when the remotes cannot say: an
	// `upstream` already answers it, and a remote with no account cannot ask.
	const origin = remotes.find((remote) => remote.name === 'origin');
	const hasUpstream = remotes.some((remote) => remote.name === 'upstream' && remote.provider);
	const originParent = origin?.accountId && origin.locator && !hasUpstream
		? await parentOf(origin.accountId, origin.locator)
		: null;

	const { repo, problem } = settleRepo({
		remotes,
		accounts,
		pin,
		behaviour,
		originParent,
		capabilitiesOf: (provider) => getHostAdapter(provider)?.items?.capabilities ?? null,
		linksFor: (provider, locator, accountId) => {
			const ref = accountId ? refs.find((entry) => entry.account.id === accountId) : null;
			return ref ? ref.adapter.links(ref.credentials, locator) : publicLinks(provider, locator);
		}
	});

	return { remotes, accounts, repo, problem };
}

/** The account row and adapter `home` is read through, or why there is none. */
export function homeAccountOf(repo: HostRepoContext): HostAccountRef | null {
	return repo.home.accountId ? hostAccountById(repo.home.accountId) : null;
}

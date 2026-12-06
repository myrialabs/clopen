/**
 * "Open in worktree" — from an issue or pull request to an agent that is
 * already working on it.
 *
 * Four things happen, in an order chosen so a failure never leaves a mess:
 *
 *   1. Read the item (body + comments) while nothing has been created yet, so a
 *      provider outage costs nothing.
 *   2. Create the worktree — the expensive, visible step.
 *   3. Create the branch inside it. Best effort: a project that is not a git
 *      repository, or one whose branch name is already taken, still gets a
 *      worktree and a session. Losing the whole action over a branch name would
 *      be a poor trade.
 *   4. Create the session, record the link, and compose the first message.
 *
 * The state transition runs last and NEVER fails the action. Moving a ticket is
 * a courtesy; the worktree and the session are the thing the user asked for, and
 * throwing away both because a label change was rejected would be absurd.
 */

import { sessionQueries, itemLinkQueries } from '$backend/database/queries';
import { execGit } from '$backend/git/git-executor';
import { gitService } from '$backend/git/git-service';
import { resolveGitEnv } from '$backend/git/identity';
import { createWorktree } from '$backend/worktrees';
import type { EngineType } from '$shared/types/unified';
import type { OpenInWorktreeResult, HostItemDetail, HostItemKind, HostRepoContext } from '$shared/types/git-hosting';
import { itemService } from '../items';
import { buildOpenInWorktreePrompt } from './prompts';
import { debug } from '$shared/utils/logger';

/** Worktree names are capped at 80 by the create route; leave room for the id. */
const MAX_WORKTREE_NAME = 60;

/**
 * A branch-safe slug.
 *
 * git refuses a lot of things in a ref name — spaces, `..`, `~`, `^`, `:`, a
 * trailing dot, a leading dash. Rather than encode that rule set, this reduces
 * to `[a-z0-9-]`, which is a strict subset of what git allows and also survives
 * being a directory name on Windows.
 */
function slugify(text: string, maxWords = 6): string {
	return text
		.toLowerCase()
		.normalize('NFKD')
		// Combining marks are dropped rather than left for the character class to
		// turn into spaces: `ü` decomposes to `u` + a diaeresis, and without this
		// an issue titled "münchen" produces the branch `mu-nchen`.
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^\w\s-]/g, ' ')
		.trim()
		.split(/[\s_-]+/)
		.filter(Boolean)
		.slice(0, maxWords)
		.join('-')
		.slice(0, 50)
		.replace(/^-+|-+$/g, '');
}

/** Fill the binding's branch template. Unknown placeholders are left alone. */
export function renderBranchName(template: string, item: { kind: HostItemKind; identifier: string; title: string }): string {
	const slug = slugify(item.title);
	const rendered = template
		.replace(/\{kind\}/g, item.kind === 'pull-request' ? 'pr' : 'issue')
		.replace(/\{identifier\}/g, slugify(item.identifier, 3) || item.identifier)
		.replace(/\{slug\}/g, slug)
		.replace(/\/{2,}/g, '/')
		.replace(/-{2,}/g, '-')
		.replace(/[-/]+$/g, '');

	// A template that rendered to nothing (an item with an unslugifiable title
	// and a template of only `{slug}`) would produce `git checkout -b ""`.
	return rendered || `${item.kind === 'pull-request' ? 'pr' : 'issue'}/${item.identifier}`;
}

function worktreeNameFor(item: { identifier: string; title: string }): string {
	const name = `#${item.identifier} ${item.title}`.trim();
	return name.length > MAX_WORKTREE_NAME ? `${name.slice(0, MAX_WORKTREE_NAME - 1)}…` : name;
}

export async function openInWorktree(input: {
	projectId: string;
	kind: HostItemKind;
	itemId: string;
	engine: EngineType;
	userId: string;
}): Promise<OpenInWorktreeResult> {
	const { repo, items, context } = await itemService.require(input.projectId);

	const item: HostItemDetail = await items.get(context, input.kind, input.itemId);
	const plan = branchPlanFor(item, repo, context.behaviour.branchTemplate, items.pullHeadRef?.(item.id) ?? null);

	const worktree = await createWorktree({
		projectId: input.projectId,
		name: worktreeNameFor(item),
		createdBy: input.userId
	});

	const branch = await applyBranchPlan(input.projectId, worktree.worktree.path, plan);

	const session = sessionQueries.create({
		project_id: input.projectId,
		title: worktreeNameFor(item),
		engine: input.engine,
		started_at: new Date().toISOString(),
		worktree_id: worktree.worktree.id
	});

	itemLinkQueries.upsert({
		projectId: input.projectId,
		locator: context.locator,
		itemKind: input.kind,
		itemIdentifier: item.identifier,
		itemTitle: item.title,
		itemUrl: item.url,
		worktreeId: worktree.worktree.id,
		sessionId: session.id,
		branch
	});

	// Moving an item applies to issues: a pull request's state is its merge.
	const transition = item.kind === 'issue'
		? await applyTransition(context.behaviour.transitionOnOpen, input, item.kind, item.id)
		: { applied: null, error: null };

	return {
		worktreeId: worktree.worktree.id,
		worktreeName: worktree.worktree.name,
		sessionId: session.id,
		branch,
		prompt: buildOpenInWorktreePrompt(item, {
			branch,
			branchMode: plan.mode,
			locator: context.locator
		}),
		transitionedTo: transition.applied,
		transitionError: transition.error,
		needsSetup: !worktree.carriedIgnoredFiles
	};
}

/**
 * Which branch the worktree goes on.
 *
 * Opening a PULL REQUEST means reviewing code that already exists, so its
 * branch is checked out rather than invented. Opening an ISSUE means writing
 * code that does not, so a branch is created from the template. Getting this
 * backwards would drop someone into an empty branch and ask them to review it.
 *
 * A pull request from a fork has a branch the home repository does not have,
 * and its name may well be `main`. It is fetched through the service's own
 * pull-request ref and checked out under a name that cannot collide.
 */
export function branchPlanFor(
	item: Pick<HostItemDetail, 'kind' | 'identifier' | 'title' | 'headBranch' | 'isCrossRepository' | 'headRepo'>,
	repo: Pick<HostRepoContext, 'home' | 'push'>,
	template: string,
	pullHeadRef: string | null
): BranchPlan {
	if (item.kind !== 'pull-request' || !item.headBranch) {
		return { mode: 'create', name: renderBranchName(template, item) };
	}
	// The project's own fork: its branch is on the push remote under its real
	// name, which is what lets follow-up commits be pushed to the pull request.
	const ownFork = item.isCrossRepository === true && !!item.headRepo && item.headRepo === repo.push.locator;
	if (item.isCrossRepository && !ownFork && pullHeadRef && repo.home.remote) {
		return {
			mode: 'fetch',
			name: `pr/${slugify(item.identifier, 3) || item.identifier}-${slugify(item.headBranch, 8) || 'head'}`,
			remote: repo.home.remote,
			ref: pullHeadRef
		};
	}
	// The branch lives where branches are pushed — the fork, in the fork workflow.
	return { mode: 'checkout', name: item.headBranch, remote: repo.push.remote ?? repo.home.remote ?? 'origin' };
}

export type BranchPlan =
	/** Invent a branch from the template. */
	| { mode: 'create'; name: string }
	/** Move onto a branch that exists on `remote`. */
	| { mode: 'checkout'; name: string; remote: string }
	/** Fetch `ref` (a pull request's head) from `remote` into a new local branch. */
	| { mode: 'fetch'; name: string; remote: string; ref: string };

/** The credential env for a remote, so a fetch from a private repository authenticates. */
async function envFor(projectId: string, cwd: string, remote: string) {
	const remotes = await gitService.getRemotes(cwd).catch(() => []);
	const target = remotes.find((entry) => entry.name === remote);
	return target ? resolveGitEnv(projectId, target.fetchUrl || target.pushUrl) : {};
}

/**
 * Put the new worktree on the right branch, best effort.
 *
 * Every failure here degrades to "the worktree is on whatever branch it cloned
 * with", which is still a usable session. Losing the worktree, the session and
 * the prompt because a branch name was taken would be a much worse trade — and
 * a project that is not a git repository at all still deserves the session.
 */
async function applyBranchPlan(projectId: string, cwd: string, plan: BranchPlan): Promise<string> {
	try {
		if (plan.mode === 'create') {
			await gitService.createBranch(cwd, plan.name);
			return plan.name;
		}

		const env = await envFor(projectId, cwd, plan.remote);
		if (plan.mode === 'fetch') {
			const target = `refs/remotes/${plan.remote}/${plan.name}`;
			const fetched = await execGit(['fetch', plan.remote, `+${plan.ref}:${target}`], cwd, { env });
			if (fetched.exitCode !== 0) throw new Error(fetched.stderr || `Could not fetch ${plan.ref}`);
			await gitService.createBranch(cwd, plan.name, target);
			return plan.name;
		}

		// The pull request's branch may exist locally, may only exist on the
		// remote, or may not have been fetched into this clone yet — so fetch
		// first, try the local checkout, and fall back to branching off the
		// remote-tracking ref.
		await gitService.fetch(cwd, plan.remote, env).catch(() => '');
		try {
			await gitService.switchBranch(cwd, plan.name);
		} catch {
			await gitService.createBranch(cwd, plan.name, `${plan.remote}/${plan.name}`);
		}
		return plan.name;
	} catch (error) {
		debug.warn('git-hosting', `Could not put the worktree on "${plan.name}":`, error);
		// Report the branch the work is actually on, not the one we wanted: a PR
		// composer prefilled with a branch that does not exist is worse than one
		// that has to ask.
		return currentBranch(cwd);
	}
}

/** The branch the worktree ended up on, or a readable placeholder. */
async function currentBranch(cwd: string): Promise<string> {
	try {
		const info = await gitService.getBranches(cwd);
		return info.current || 'HEAD';
	} catch {
		return 'HEAD';
	}
}

/**
 * Apply a configured transition, reporting rather than throwing.
 *
 * Both outcomes are returned so the UI can be honest: "moved to In Progress" and
 * "could not move it — you are not a collaborator" are different messages, and
 * silence would be worse than either.
 */
async function applyTransition(
	state: string | null,
	input: { projectId: string },
	kind: HostItemKind,
	itemId: string
): Promise<{ applied: string | null; error: string | null }> {
	if (!state) return { applied: null, error: null };

	try {
		await itemService.transition(input.projectId, kind, itemId, state);
		return { applied: state, error: null };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		debug.warn('git-hosting', `Configured transition to "${state}" failed:`, error);
		return { applied: null, error: detail };
	}
}

/** Exported for the PR flow, which applies its own configured transition. */
export async function applyConfiguredTransition(
	projectId: string,
	kind: HostItemKind,
	itemId: string,
	state: string | null
): Promise<{ applied: string | null; error: string | null }> {
	return applyTransition(state, { projectId }, kind, itemId);
}

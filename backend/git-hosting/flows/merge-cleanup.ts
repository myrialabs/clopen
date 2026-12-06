/**
 * Tidying up after a pull request merges.
 *
 * Everything here deletes something, so every step is opt-in, decided from
 * the repository rather than assumed, and reported back one line each —
 * including the steps that were skipped and why. Nothing is forced:
 *
 *   - the local head is deleted only when its tip IS the commit the pull
 *     request pointed at. After a squash or rebase merge the branch is never
 *     "merged" by ancestry, so `git branch -d` would always refuse and `-D`
 *     would always succeed; comparing tips is what tells "everything here
 *     went into the pull request" from "there is local work on top".
 *   - the base is only ever fast-forwarded, never merged or rebased.
 *   - a checkout over uncommitted changes is not attempted.
 */

import { execGit, type GitIdentityEnv } from '$backend/git/git-executor';
import { assertSafeGitRevish } from '$backend/git/git-spawn-validation';
import type { MergeCleanupStep, PullRequestLocalState } from '$shared/types/git-hosting';
import { debug } from '$shared/utils/logger';

const NETWORK_TIMEOUT_MS = 120_000;

async function branchSha(cwd: string, branch: string): Promise<string | null> {
	const result = await execGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], cwd, { okExitCodes: [1] });
	return result.exitCode === 0 ? result.stdout.trim() || null : null;
}

async function currentBranch(cwd: string): Promise<string | null> {
	const result = await execGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd, { okExitCodes: [1] });
	return result.exitCode === 0 ? result.stdout.trim() || null : null;
}

/** The remote a branch tracks, or null when it tracks nothing. */
export async function upstreamRemoteOf(cwd: string, branch: string): Promise<string | null> {
	const result = await execGit(['config', '--get', `branch.${branch}.remote`], cwd, { okExitCodes: [1] });
	const remote = result.exitCode === 0 ? result.stdout.trim() : '';
	// `.` means "tracks a local branch" — no remote to talk to.
	return remote && remote !== '.' ? remote : null;
}

function failure(result: { stderr: string; stdout: string }): string {
	return (result.stderr || result.stdout).trim().split('\n').slice(-2).join(' ') || 'git reported an error';
}

export async function readPullRequestLocalState(
	cwd: string,
	head: string,
	headSha: string | null
): Promise<PullRequestLocalState> {
	assertSafeGitRevish(head, 'branch name');
	const [sha, current, status] = await Promise.all([
		branchSha(cwd, head),
		currentBranch(cwd),
		execGit(['status', '--porcelain=v1', '--untracked-files=no'], cwd)
	]);
	return {
		branchExists: sha !== null,
		isCurrent: current === head,
		matchesHead: sha !== null && !!headSha && sha === headSha,
		hasChanges: status.exitCode === 0 && status.stdout.trim().length > 0
	};
}

/**
 * Drop `remote/head` once the branch it mirrors is gone on the provider.
 *
 * Local-only — no fetch — and only that one ref, so a stale tracking branch
 * does not keep offering itself in the Branches view.
 */
export async function dropRemoteTrackingRef(cwd: string, remote: string, head: string): Promise<void> {
	assertSafeGitRevish(head, 'branch name');
	const ref = `refs/remotes/${remote}/${head}`;
	const exists = await execGit(['rev-parse', '--verify', '--quiet', ref], cwd, { okExitCodes: [1] });
	if (exists.exitCode !== 0) return;
	await execGit(['update-ref', '-d', ref], cwd);
}

/**
 * Move off the merged head onto an up-to-date base, then delete the head.
 *
 * Stops at the first step whose failure would make the next one wrong: a
 * checkout that did not happen means the head is still checked out, and
 * deleting it then would fail anyway — better to say why up front.
 */
export async function cleanUpLocalBranch(input: {
	cwd: string;
	head: string;
	base: string;
	headSha: string | null;
	envFor: (remote: string) => Promise<GitIdentityEnv>;
}): Promise<MergeCleanupStep[]> {
	const { cwd, head, base } = input;
	assertSafeGitRevish(head, 'branch name');
	assertSafeGitRevish(base, 'branch name');

	const steps: MergeCleanupStep[] = [];
	const state = await readPullRequestLocalState(cwd, head, input.headSha);

	if (!state.branchExists) {
		steps.push({ label: `Delete local ${head}`, status: 'skipped', detail: 'There is no local branch with that name.' });
		return steps;
	}

	let current = await currentBranch(cwd);

	if (state.isCurrent) {
		if (state.hasChanges) {
			steps.push({
				label: `Switch to ${base}`,
				status: 'skipped',
				detail: `${head} has uncommitted changes, so this workspace stays on it.`
			});
			return steps;
		}
		// `checkout <name>` also creates a tracking branch from a unique
		// remote one, which is the fresh-worktree case with no local base.
		const checkout = await execGit(['checkout', base], cwd);
		if (checkout.exitCode !== 0) {
			steps.push({ label: `Switch to ${base}`, status: 'failed', detail: failure(checkout) });
			return steps;
		}
		steps.push({ label: `Switch to ${base}`, status: 'done', detail: null });
		current = base;
	}

	const baseRemote = (await upstreamRemoteOf(cwd, base)) ?? 'origin';
	const env = await input.envFor(baseRemote);
	if (current === base) {
		const pull = await execGit(['pull', '--ff-only'], cwd, { timeout: NETWORK_TIMEOUT_MS, env });
		steps.push(pull.exitCode === 0
			? { label: `Update ${base}`, status: 'done', detail: null }
			: { label: `Update ${base}`, status: 'failed', detail: failure(pull) });
	} else if (await branchSha(cwd, base)) {
		// Not checked out, so it can be moved without touching the worktree.
		// No leading `+`: git refuses anything that is not a fast-forward.
		const fetch = await execGit(['fetch', baseRemote, `${base}:${base}`], cwd, { timeout: NETWORK_TIMEOUT_MS, env });
		steps.push(fetch.exitCode === 0
			? { label: `Update ${base}`, status: 'done', detail: null }
			: { label: `Update ${base}`, status: 'failed', detail: failure(fetch) });
	}

	if (!state.matchesHead) {
		steps.push({
			label: `Delete local ${head}`,
			status: 'skipped',
			detail: 'Its tip is not the commit that was merged, so it may hold work the pull request did not. Kept.'
		});
		return steps;
	}

	const remove = await execGit(['branch', '-D', head], cwd);
	steps.push(remove.exitCode === 0
		? { label: `Delete local ${head}`, status: 'done', detail: null }
		: { label: `Delete local ${head}`, status: 'failed', detail: failure(remove) });

	debug.log('git-hosting', `Cleaned up ${head} after merge: ${steps.map((step) => step.status).join(', ')}`);
	return steps;
}

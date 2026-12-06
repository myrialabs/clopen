/**
 * Branch naming for "open in worktree".
 *
 * This is the piece of the flow with no network and no database, and it is also
 * the piece that produces a value git either accepts or refuses. A template that
 * renders to something git rejects turns the whole action into a worktree on a
 * detached HEAD, so the cases below are the ones that would produce a bad ref.
 */

import { describe, it, expect } from 'bun:test';

import { branchPlanFor, renderBranchName } from './open-in-worktree';
import { DEFAULT_BRANCH_TEMPLATE } from '$shared/types/git-hosting';

const issue = (title: string, identifier = '123') => ({
	kind: 'issue' as const,
	identifier,
	title
});

describe('renderBranchName', () => {
	it('fills the default template', () => {
		expect(renderBranchName(DEFAULT_BRANCH_TEMPLATE, issue('Sessions drop on reconnect')))
			.toBe('issue/123-sessions-drop-on-reconnect');
	});

	it('calls a pull request pr, not pull-request', () => {
		expect(
			renderBranchName(DEFAULT_BRANCH_TEMPLATE, {
				kind: 'pull-request',
				identifier: '9',
				title: 'Retry the handshake'
			})
		).toBe('pr/9-retry-the-handshake');
	});

	it('strips characters git refuses in a ref name', () => {
		// Spaces, `~`, `^`, `:` and `..` are all rejected by git; the slug reduces
		// to [a-z0-9-], which is a strict subset of what it accepts.
		const branch = renderBranchName(DEFAULT_BRANCH_TEMPLATE, issue('Fix: crash on ~/.. paths ^HEAD'));
		expect(branch).toMatch(/^issue\/123-[a-z0-9-]+$/);
		expect(branch).not.toContain('..');
	});

	it('never emits a trailing separator when the title slugifies to nothing', () => {
		const branch = renderBranchName(DEFAULT_BRANCH_TEMPLATE, issue('!!! ???'));
		expect(branch).toBe('issue/123');
		expect(branch.endsWith('-')).toBe(false);
		expect(branch.endsWith('/')).toBe(false);
	});

	it('falls back rather than returning an empty ref', () => {
		// `git checkout -b ""` is the failure this guards: a template of only
		// `{slug}` against an unslugifiable title renders to nothing.
		expect(renderBranchName('{slug}', issue('———'))).toBe('issue/123');
	});

	it('honours a custom template', () => {
		expect(renderBranchName('feat/{identifier}', issue('Anything'))).toBe('feat/123');
	});

	it('collapses repeated separators left by an empty placeholder', () => {
		expect(renderBranchName('{kind}/{slug}--{identifier}', issue('Cache miss')))
			.toBe('issue/cache-miss-123');
	});
});

describe('branchPlanFor', () => {
	const ref = (remote: string | null, locator: string) => ({
		remote,
		provider: 'github' as const,
		host: 'github.com',
		locator,
		accountId: 'a1',
		links: null,
		defaultBranch: 'main'
	});
	const sameRepo = { home: ref('origin', 'acme/web'), push: ref('origin', 'acme/web') };
	const forkLayout = { home: ref('upstream', 'acme/web'), push: ref('origin', 'me/web') };
	const pr = (headBranch: string, isCrossRepository: boolean, headRepo?: string) => ({
		kind: 'pull-request' as const,
		identifier: '42',
		title: 'Fix the cache',
		headBranch,
		isCrossRepository,
		...(headRepo && { headRepo })
	});

	it('creates a branch for an issue', () => {
		expect(branchPlanFor(issue('Cache miss'), sameRepo, DEFAULT_BRANCH_TEMPLATE, 'refs/pull/123/head'))
			.toEqual({ mode: 'create', name: 'issue/123-cache-miss' });
	});

	it('checks out a same-repository pull request from the remote branches are pushed to', () => {
		expect(branchPlanFor(pr('fix-cache', false), forkLayout, DEFAULT_BRANCH_TEMPLATE, 'refs/pull/42/head'))
			.toEqual({ mode: 'checkout', name: 'fix-cache', remote: 'origin' });
	});

	it('fetches a fork pull request through its pull ref, under a name that cannot collide', () => {
		// A fork's `main` must never become the local `main`.
		expect(branchPlanFor(pr('main', true), forkLayout, DEFAULT_BRANCH_TEMPLATE, 'refs/pull/42/head'))
			.toEqual({ mode: 'fetch', name: 'pr/42-main', remote: 'upstream', ref: 'refs/pull/42/head' });
	});

	it('checks out a pull request from the project\'s own fork under its real name, so it can be pushed to', () => {
		expect(branchPlanFor(pr('fix-cache', true, 'me/web'), forkLayout, DEFAULT_BRANCH_TEMPLATE, 'refs/pull/42/head'))
			.toEqual({ mode: 'checkout', name: 'fix-cache', remote: 'origin' });
	});

	it('fetches a stranger\'s fork even in the fork workflow', () => {
		expect(branchPlanFor(pr('fix-cache', true, 'someone/web'), forkLayout, DEFAULT_BRANCH_TEMPLATE, 'refs/pull/42/head'))
			.toEqual({ mode: 'fetch', name: 'pr/42-fix-cache', remote: 'upstream', ref: 'refs/pull/42/head' });
	});

	it('falls back to a checkout when the home repository has no remote to fetch from', () => {
		const pinned = { home: ref(null, 'acme/issues'), push: ref('origin', 'acme/web') };
		expect(branchPlanFor(pr('feature', true), pinned, DEFAULT_BRANCH_TEMPLATE, 'refs/pull/42/head'))
			.toEqual({ mode: 'checkout', name: 'feature', remote: 'origin' });
	});
});

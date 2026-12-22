/**
 * Settling which repository a project looks at.
 *
 * `settleRepo` is pure — remotes and accounts in, `home`/`push` out — so each
 * real-world layout is one case here: a plain clone, the fork workflow set up
 * by hand or by `gh repo fork`, a fork the service reports without an
 * `upstream` remote, two accounts on one service, a pinned account or
 * repository, a service with no connected account, a broken sign-in, a
 * service Clopen cannot read items from, and a repository with no hosted
 * remote at all.
 */

import { describe, expect, test } from 'bun:test';
import type { HostAccount, HostItemCapabilities, HostRemote } from '$shared/types/git-hosting';
import { DEFAULT_REPO_BEHAVIOUR } from '$shared/types/git-hosting';
import { repositoryAddress, settleRepo, type SettleInput } from './repo-context';

const CAPS = { pullRequests: true } as HostItemCapabilities;

function remote(name: string, locator: string, accountId: string | null, overrides: Partial<HostRemote> = {}): HostRemote {
	return {
		name,
		url: `git@github.com:${locator}.git`,
		host: 'github.com',
		provider: 'github',
		locator,
		accountId,
		links: null,
		defaultBranch: 'main',
		...overrides
	};
}

function account(accountId: string, overrides: Partial<HostAccount> = {}): HostAccount {
	return {
		accountId,
		provider: 'github',
		providerName: 'GitHub',
		label: accountId,
		host: 'github.com',
		login: accountId,
		status: 'ok',
		statusDetail: null,
		...overrides
	};
}

function settle(input: Partial<SettleInput>) {
	return settleRepo({
		remotes: [],
		accounts: [account('personal')],
		pin: null,
		behaviour: { ...DEFAULT_REPO_BEHAVIOUR },
		originParent: null,
		capabilitiesOf: (provider) => (provider === 'github' || provider === 'gitlab' ? CAPS : null),
		linksFor: () => null,
		...input
	});
}

describe('settleRepo', () => {
	test('a plain clone: home and push are origin', () => {
		const { repo, problem } = settle({ remotes: [remote('origin', 'acme/web', 'personal')] });
		expect(repo?.home.locator).toBe('acme/web');
		expect(repo?.push.locator).toBe('acme/web');
		expect(repo?.isFork).toBe(false);
		expect(repo?.source).toBe('detected');
		expect(repo?.account?.accountId).toBe('personal');
		expect(problem).toBeNull();
	});

	test('no remote on a known service: nothing to settle', () => {
		const { repo, problem } = settle({
			remotes: [remote('origin', 'x', null, { provider: null, locator: null, host: 'git.sr.ht' })]
		});
		expect(repo).toBeNull();
		expect(problem).toBeNull();
	});

	test('the fork workflow by remote names: items from upstream, branches to origin', () => {
		const { repo } = settle({
			remotes: [remote('origin', 'me/web', 'personal'), remote('upstream', 'acme/web', 'personal')]
		});
		expect(repo?.home.locator).toBe('acme/web');
		expect(repo?.home.remote).toBe('upstream');
		expect(repo?.push.locator).toBe('me/web');
		expect(repo?.push.remote).toBe('origin');
		expect(repo?.isFork).toBe(true);
	});

	test('a fork the service reports, with no upstream remote', () => {
		const { repo } = settle({
			remotes: [remote('origin', 'me/web', 'personal')],
			originParent: 'acme/web',
			linksFor: (_provider, locator) => ({ repo: `https://github.com/${locator}` } as never)
		});
		expect(repo?.home.locator).toBe('acme/web');
		expect(repo?.home.remote).toBeNull();
		expect(repo?.home.links?.repo).toBe('https://github.com/acme/web');
		expect(repo?.push.locator).toBe('me/web');
		expect(repo?.isFork).toBe(true);
	});

	test('origin and upstream on different services are not a fork', () => {
		const { repo } = settle({
			remotes: [
				remote('origin', 'acme/web', 'personal'),
				remote('upstream', 'acme/web-mirror', null, { provider: 'gitlab', host: 'gitlab.com' })
			]
		});
		expect(repo?.home.locator).toBe('acme/web');
		expect(repo?.isFork).toBe(false);
	});

	test('the first remote with an account wins over an unserved origin', () => {
		const { repo } = settle({
			remotes: [
				remote('origin', 'acme/web', null, { provider: 'gitlab', host: 'gitlab.com' }),
				remote('mirror', 'acme/web', 'personal')
			]
		});
		expect(repo?.home.provider).toBe('github');
		expect(repo?.home.remote).toBe('mirror');
	});

	test('a remote on a service with no account asks to connect, links still work', () => {
		const { repo, problem } = settle({
			remotes: [remote('origin', 'acme/web', null, { links: { repo: 'https://github.com/acme/web' } as never })],
			accounts: []
		});
		expect(repo?.home.links?.repo).toBe('https://github.com/acme/web');
		expect(repo?.account).toBeNull();
		expect(problem).toEqual({ kind: 'connect', provider: 'github', host: 'github.com' });
	});

	test('an account that can no longer sign in asks to sign in again', () => {
		const { problem } = settle({
			remotes: [remote('origin', 'acme/web', 'personal')],
			accounts: [account('personal', { status: 'needs_auth', statusDetail: 'Token revoked' })]
		});
		expect(problem).toEqual({ kind: 'sign-in', provider: 'github', accountId: 'personal', detail: 'Token revoked' });
	});

	test('a pinned account reads every repository on its host, fork included', () => {
		const { repo } = settle({
			remotes: [remote('origin', 'me/web', 'personal'), remote('upstream', 'acme/web', 'personal')],
			accounts: [account('personal'), account('work')],
			pin: { accountId: 'work', locator: null }
		});
		expect(repo?.home.accountId).toBe('work');
		expect(repo?.push.accountId).toBe('work');
		expect(repo?.account?.accountId).toBe('work');
		expect(repo?.source).toBe('pinned');
	});

	test('a pinned account on another host leaves the repository alone', () => {
		const { repo } = settle({
			remotes: [remote('origin', 'acme/web', 'personal')],
			accounts: [account('personal'), account('ghe', { host: 'ghe.example.com' })],
			pin: { accountId: 'ghe', locator: null }
		});
		expect(repo?.home.accountId).toBe('personal');
		expect(repo?.source).toBe('detected');
	});

	test('a pin to an account that is gone is ignored', () => {
		const { repo } = settle({
			remotes: [remote('origin', 'acme/web', 'personal')],
			pin: { accountId: 'deleted', locator: null }
		});
		expect(repo?.home.accountId).toBe('personal');
		expect(repo?.source).toBe('detected');
	});

	test('a pinned repository no remote names: issues from it, branches still to origin', () => {
		const { repo } = settle({
			remotes: [remote('origin', 'acme/web', 'personal')],
			pin: { accountId: null, locator: 'acme/issues' }
		});
		expect(repo?.home.locator).toBe('acme/issues');
		expect(repo?.home.remote).toBeNull();
		expect(repo?.home.accountId).toBe('personal');
		expect(repo?.push.locator).toBe('acme/web');
		expect(repo?.source).toBe('pinned');
	});

	test('a pinned repository that another remote names takes that remote', () => {
		const { repo } = settle({
			remotes: [remote('origin', 'acme/web', 'personal'), remote('other', 'acme/api', 'personal')],
			pin: { accountId: null, locator: 'acme/api' }
		});
		expect(repo?.home.remote).toBe('other');
	});

	test('a service Clopen cannot read items from still settles, with no capabilities', () => {
		const { repo, problem } = settle({
			remotes: [remote('origin', 'team/repo', 'bb', { provider: 'bitbucket', host: 'bitbucket.org' })],
			accounts: [account('bb', { provider: 'bitbucket', host: 'bitbucket.org' })]
		});
		expect(repo?.home.provider).toBe('bitbucket');
		expect(repo?.capabilities).toBeNull();
		expect(problem).toBeNull();
	});

	test('candidates are every hosted locator, once', () => {
		const { repo } = settle({
			remotes: [remote('origin', 'me/web', 'personal'), remote('upstream', 'acme/web', 'personal'), remote('backup', 'me/web', 'personal')]
		});
		expect(repo?.candidates).toEqual(['me/web', 'acme/web']);
	});
});

describe('repositoryAddress', () => {
	const LINKS = { repo: 'https://github.com/acme/web' } as HostRemote['links'];
	const unknown = { provider: null, locator: null, links: null } as const;

	test('no remote, or only a local path, has no address', () => {
		expect(repositoryAddress([])).toBeNull();
		expect(repositoryAddress([remote('origin', '', null, { ...unknown, url: '/srv/repos/web.git', host: null })])).toBeNull();
	});

	test('an SSH remote on a known service opens its page', () => {
		expect(repositoryAddress([remote('origin', 'acme/web', null, { links: LINKS })])).toEqual({
			webUrl: 'https://github.com/acme/web',
			url: 'git@github.com:acme/web.git'
		});
	});

	test('an https remote on an unknown server opens without its token', () => {
		const url = 'https://me:s3cret@git.example.com/acme/web.git';
		expect(repositoryAddress([remote('origin', '', null, { ...unknown, url, host: 'git.example.com' })])).toEqual({
			webUrl: 'https://git.example.com/acme/web',
			url: 'https://git.example.com/acme/web.git'
		});
	});

	test('an SSH remote on an unknown server can only be copied', () => {
		const url = 'git@git.example.com:acme/web.git';
		expect(repositoryAddress([remote('origin', '', null, { ...unknown, url, host: 'git.example.com' })])).toEqual({ webUrl: null, url });
	});
});

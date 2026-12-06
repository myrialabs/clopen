/**
 * Git hosting adapters, keyed by integration provider id — one per service.
 *
 * The provider id IS the host kind — `github`, `gitlab`, `gitea`, `bitbucket`
 * — so an account row says which adapter serves it without a lookup table.
 * Adding a service is a folder in `providers/` and a line here.
 */

import type { GitHostKind } from '$shared/types/git-hosting';
import { GIT_HOST_KINDS } from '$shared/types/git-hosting';
import type { HostAdapter } from './types';
import { githubAdapter } from './providers/github';
import { gitlabAdapter } from './providers/gitlab';
import { giteaAdapter } from './providers/gitea';
import { bitbucketAdapter } from './providers/bitbucket';

const adapters: Record<GitHostKind, HostAdapter> = {
	github: githubAdapter,
	gitlab: gitlabAdapter,
	gitea: giteaAdapter,
	bitbucket: bitbucketAdapter
};

export function isGitHostKind(value: string): value is GitHostKind {
	return (GIT_HOST_KINDS as readonly string[]).includes(value);
}

export function getHostAdapter(provider: string): HostAdapter | null {
	return isGitHostKind(provider) ? adapters[provider] : null;
}

/**
 * Which service a bare hostname belongs to, for a remote no account serves.
 *
 * Only the cloud hosts can be named from a hostname. A self-hosted server is
 * recognised by the account that points at it, never by guessing from its name.
 */
export function cloudHostKind(host: string): GitHostKind | null {
	switch (host) {
		case 'github.com':
			return 'github';
		case 'gitlab.com':
			return 'gitlab';
		case 'bitbucket.org':
			return 'bitbucket';
		case 'codeberg.org':
			return 'gitea';
		default:
			return null;
	}
}

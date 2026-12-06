/**
 * GitHub (and Enterprise Server) — one adapter, assembled from its halves:
 * the repository and account calls (`repos.ts`), and issues, pull requests
 * and Actions (`items.ts`). Both share one client, so they spend one ETag
 * cache and one rate limit.
 */

import type { HostAdapter } from '../../types';
import { githubRepos } from './repos';
import { githubItems, githubRuns } from './items';

export const githubAdapter: HostAdapter = {
	...githubRepos,
	checks: { ...githubRepos.checks, ...githubRuns },
	items: githubItems
};

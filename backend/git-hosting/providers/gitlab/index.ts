/**
 * GitLab (gitlab.com and self-managed) — one adapter, assembled from its
 * halves: the project and account calls (`repos.ts`), and issues, merge
 * requests and pipelines (`items.ts`). Both share one client.
 */

import type { HostAdapter } from '../../types';
import { gitlabRepos } from './repos';
import { gitlabItems, gitlabRuns } from './items';

export const gitlabAdapter: HostAdapter = {
	...gitlabRepos,
	checks: { ...gitlabRepos.checks, ...gitlabRuns },
	items: gitlabItems
};

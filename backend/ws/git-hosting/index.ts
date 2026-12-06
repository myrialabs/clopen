/**
 * Git hosting routes — the repository a project lives on, and the issues,
 * pull requests and CI on it.
 *
 * Importing `$backend/git-hosting` is what registers its side effects (account
 * probes, git config refresh), so merging this router is what switches git
 * hosting on.
 */

import { createRouter } from '$shared/utils/ws-server';
import { repoHandler } from './repos';
import { itemsHandler } from './items';
import { itemActionsHandler } from './actions';
import { pullRequestHandler } from './pull-requests';
import { eventsHandler } from './events';

export const gitHostingRouter = createRouter()
	.merge(repoHandler)
	.merge(itemsHandler)
	.merge(itemActionsHandler)
	.merge(pullRequestHandler)
	.merge(eventsHandler);

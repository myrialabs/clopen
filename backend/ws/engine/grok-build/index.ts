/**
 * Grok Build Engine Router
 *
 * Combines status detection and account management handlers.
 */

import { createRouter } from '$shared/utils/ws-server';
import { grokBuildStatusHandler } from './status';
import { grokBuildAccountsHandler } from './accounts';

export const grokBuildEngineRouter = createRouter()
	.merge(grokBuildStatusHandler)
	.merge(grokBuildAccountsHandler);

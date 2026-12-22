/**
 * Git hosting — GitHub, GitLab, Gitea/Forgejo and Bitbucket, as the services a
 * repository lives on, and the issues, pull requests and CI on it.
 *
 *   types.ts          the adapter contract — one adapter per service
 *   registry.ts       provider id → adapter
 *   providers/        the adapters
 *   repo-context.ts   which repository a project looks at: home, push, fork, pin
 *   bindings.ts       what a project chose by hand: the pin and the behaviour
 *   accounts.ts       which connected account answers for a host or a remote
 *   credentials.ts    a credential as it should be used now (linked CLI, OAuth refresh)
 *   repos.ts          repository operations: owners, publish, fork, CI per commit
 *   items.ts          issues and pull requests on the project's repository
 *   flows/            open in worktree, the pull-request composer, merge cleanup
 *   cli.ts, auth/     signing in — CLIs already on this machine, device and browser flows
 *   git-credential    the hosting half of the git credential helper
 *   health.ts         account health for the integrations hub
 *
 * Importing this module wires its side effects: a terminal's git config names
 * the hosts that accounts answer for, so it is rewritten whenever an account
 * changes, and every hosting account gets a health probe.
 */

import { onAccountsChanged, registerAccountProbe } from '$backend/integrations';
import { refreshScopeConfigs } from '$backend/git/identity';
import { GIT_HOST_KINDS } from '$shared/types/git-hosting';
import { probeHostAccount } from './health';

onAccountsChanged(() => {
	void refreshScopeConfigs();
});

for (const provider of GIT_HOST_KINDS) {
	registerAccountProbe(provider, (accountId, projectId) => probeHostAccount(accountId, projectId));
}

export { repoService, suggestGitignore } from './repos';
export { itemService } from './items';
export { loadGitHostingContext, forgetRepoContext, readRemotes, repositoryAddress, settleRepo } from './repo-context';
export { readBinding, savePin, saveBehaviour } from './bindings';
export { getHostAdapter, isGitHostKind, cloudHostKind } from './registry';
export { accountForRemote, hostAccounts, hostAccountById } from './accounts';
export { credentialsForUse, authSourceOf } from './credentials';
export { connectHostAccount } from './auth/connect';
export { startDeviceFlow, startBrowserFlow, completeBrowserFlow, failBrowserFlow, pollFlow, cancelFlow, oauthCallbackUri } from './auth/flows';
export { detectLocal, connectFromCli, connectFromKeychain, probeServer } from './auth/local';
export { openInWorktree, renderBranchName, applyConfiguredTransition } from './flows/open-in-worktree';
export {
	buildPullRequestContext,
	draftPullRequestDescription,
	pushPullRequestHead
} from './flows/pull-requests';
export { cleanUpLocalBranch, dropRemoteTrackingRef, readPullRequestLocalState, upstreamRemoteOf } from './flows/merge-cleanup';
export { buildCheckLogPrompt, buildOpenInWorktreePrompt } from './flows/prompts';
export type { HostAdapter, HostContext, HostCredentials } from './types';

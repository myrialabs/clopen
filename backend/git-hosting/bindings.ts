/**
 * What a project chose by hand about its repository: a pinned account, a
 * pinned repository, and what opening an item does.
 *
 * Only choices are stored. Which repository a project looks at is otherwise
 * read off its git remotes on every resolution (`repo-context.ts`), so a remote
 * that changes is followed at once, and a pin is the one thing that does not
 * follow it — which is exactly what a pin is for: a monorepo whose issues live
 * in another repository, or one of two accounts on the same service.
 */

import { repoBindingQueries, parseRepoBehaviour } from '$backend/database/queries';
import type { HostRepoPin, RepoBehaviour } from '$shared/types/git-hosting';
import { DEFAULT_BRANCH_TEMPLATE, DEFAULT_REPO_BEHAVIOUR } from '$shared/types/git-hosting';

export interface StoredBinding {
	pin: HostRepoPin | null;
	behaviour: RepoBehaviour;
}

export function readBinding(projectId: string): StoredBinding {
	const row = repoBindingQueries.get(projectId);
	if (!row) return { pin: null, behaviour: { ...DEFAULT_REPO_BEHAVIOUR } };
	const pin = row.account_id || row.locator ? { accountId: row.account_id, locator: row.locator } : null;
	return { pin, behaviour: parseRepoBehaviour(row.config_json) };
}

/** Pin the account and/or repository. Null for both returns the project to its remotes. */
export function savePin(projectId: string, pin: HostRepoPin | null): void {
	const current = readBinding(projectId);
	repoBindingQueries.save({
		projectId,
		accountId: pin?.accountId?.trim() || null,
		locator: pin?.locator?.trim() || null,
		behaviour: current.behaviour
	});
}

export function saveBehaviour(projectId: string, behaviour: RepoBehaviour): void {
	const current = readBinding(projectId);
	repoBindingQueries.save({
		projectId,
		accountId: current.pin?.accountId ?? null,
		locator: current.pin?.locator ?? null,
		behaviour: {
			transitionOnOpen: behaviour.transitionOnOpen,
			transitionOnPrOpen: behaviour.transitionOnPrOpen,
			// An empty template would render every branch name to the fallback,
			// which looks like the template silently not working.
			branchTemplate: behaviour.branchTemplate.trim() || DEFAULT_BRANCH_TEMPLATE
		}
	});
}

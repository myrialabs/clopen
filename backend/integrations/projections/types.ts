/**
 * Projector contract.
 *
 * A projection is a row on another surface DERIVED from an account. Surfaces
 * never learn that accounts exist: they keep reading their own tables, and a
 * projector is the only thing that writes an integration-owned row into them.
 *
 * One projector per capability — but ONLY for capabilities whose surface owns a
 * table to write into. `agent-tools` writes an `mcp_servers` row, `database`
 * writes `db_client_connections` ones, `worktree-branching` writes them too —
 * one per live worktree branch, from `worktree_branches` — and `notifications`
 * is registered by the task that builds that surface.
 *
 * TWO CAPABILITIES CAN TARGET THE SAME TABLE, and one account can carry both: a
 * Neon account owns a connection for the project it linked AND one per worktree
 * branch it cut. That works only because migration 077 widened the projection
 * key with `target_id`; releasing by capability alone would tear down the
 * other's rows on every pass.
 *
 * A projector returns a LIST. Agent tools happens to produce exactly one row
 * per account, but that is a fact about MCP presets rather than about
 * projection: one database credential reaches every project the token can see,
 * and the user picks as many of them as they want (see migration 077).
 *
 * Git hosting and `deployments` deliberately have NO projector. Issues and
 * pull requests are never copied into the database (see migration 093), so
 * there is no derived row to keep in step — git hosting reads the account
 * directly through its adapter registry (`backend/git-hosting/registry.ts`),
 * and Deployments does the same in `backend/deployments/registry.ts`. A
 * capability without a table is a capability without a projection.
 */

import type { IntegrationCapability, IntegrationTargetKind } from '$shared/types/integrations';
import type { IntegrationAccountRow } from '$backend/database/queries';
import type { IntegrationProvider } from '../registry';

export interface ProjectionContext {
	account: IntegrationAccountRow;
	provider: IntegrationProvider;
	/** Decoded credentials. Empty when the active key could not open them. */
	credentials: Record<string, string>;
}

export interface ProjectionResult {
	targetKind: IntegrationTargetKind;
	targetId: string;
	/**
	 * True when the projection took over a row that already existed and was not
	 * created by us. Releasing an adopted row restores it instead of deleting it.
	 */
	adopted: boolean;
	/** Snapshot of the adopted row, stored so release can put it back. */
	restore: unknown | null;
}

export interface Projector {
	capability: IntegrationCapability;
	targetKind: IntegrationTargetKind;
	/**
	 * Create or refresh every derived row this account should own right now.
	 *
	 * Called on connect, credential change and capability enable. Anything the
	 * account previously projected that is NOT in the returned list gets
	 * released, so removing a link and disabling a capability are the same
	 * operation as far as the pass is concerned.
	 */
	project(context: ProjectionContext): ProjectionResult[];
	/** Remove one derived row, or hand an adopted one back untouched. */
	release(context: ProjectionContext, targetId: string, adopted: boolean, restore: unknown | null): void;
}

/**
 * Health for a hosting account.
 *
 * Asked by the integrations hub. With a project, an account that serves that
 * project's repository is probed against the repository itself — a token that
 * signs in but cannot read the repository is the failure worth naming. Every
 * other case asks the one question every service can answer: does the
 * credential still sign in, with the scopes Clopen needs.
 */

import { integrationAccountQueries } from '$backend/database/queries';
import { HostApiError } from './http';
import { credentialsForUse } from './credentials';
import { getHostAdapter } from './registry';
import { itemService } from './items';
import type { ProbeResult } from './types';

export async function probeHostAccount(accountId: string, projectId: string | null): Promise<ProbeResult | null> {
	const account = integrationAccountQueries.getById(accountId);
	if (!account) return null;
	const adapter = getHostAdapter(account.provider);
	if (!adapter) return null;

	if (projectId) {
		const repoProbe = await itemService.probe(accountId, projectId).catch(() => null);
		if (repoProbe) return repoProbe;
	}

	try {
		const credentials = await credentialsForUse(account);
		const viewer = await adapter.viewer(credentials);
		if (viewer.missingScopes.length > 0) {
			return {
				status: 'needs_config',
				detail: `Signed in as ${viewer.login}, but the token is missing: ${viewer.missingScopes.join(', ')}. Reconnect to grant them.`
			};
		}
		return { status: 'ok', detail: `Signed in as ${viewer.login}` };
	} catch (error) {
		if (error instanceof HostApiError) {
			const status = error.kind === 'auth' ? 'needs_auth' : error.kind === 'config' ? 'needs_config' : 'error';
			return { status, detail: error.message };
		}
		// A linked CLI that logged out, or an OAuth token that could not be
		// renewed, is exactly a sign-in problem.
		return { status: 'needs_auth', detail: error instanceof Error ? error.message : String(error) };
	}
}

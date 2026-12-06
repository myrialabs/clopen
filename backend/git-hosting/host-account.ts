/**
 * A connected hosting account as the client sees it — no credential in it.
 */

import { getProvider } from '$backend/integrations';
import type { HostAccount } from '$shared/types/git-hosting';
import type { HostAccountRef } from './accounts';

export function toHostAccount(ref: HostAccountRef): HostAccount {
	return {
		accountId: ref.account.id,
		provider: ref.provider,
		providerName: getProvider(ref.provider)?.name ?? ref.adapter.serviceName,
		label: ref.account.label,
		host: ref.host,
		login: ref.credentials.login || null,
		status: ref.account.status,
		statusDetail: ref.account.status_detail
	};
}

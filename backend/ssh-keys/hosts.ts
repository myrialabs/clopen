/**
 * Adding a key to a GitHub or GitLab account in one click, with the account
 * already connected under Settings → Git Accounts.
 *
 * GitHub keeps login keys and signing keys in two lists (`/user/keys`,
 * `/user/ssh_signing_keys`) behind two scopes. GitLab keeps one list where
 * each key says what it is for (`usage_type`).
 */

import { hostAccountById, hostAccounts, type HostAccountRef } from '$backend/git-hosting/accounts';
import { authSourceOf, credentialsForUse } from '$backend/git-hosting/credentials';
import { HostApiError } from '$backend/git-hosting/http';
import { githubRequest } from '$backend/git-hosting/providers/github/client';
import { gitlabRequest } from '$backend/git-hosting/providers/gitlab/client';
import { debug } from '$shared/utils/logger';
import type { SshKeyHostAccount, SshKeyHostUsage } from '$shared/types/ssh-keys';
import { keyIdentity } from './format';
import { sshKeyService } from './service';

type Provider = 'github' | 'gitlab';

interface RemoteKey {
	id: number;
	key: string;
	title?: string;
	usage_type?: 'auth' | 'signing' | 'auth_and_signing';
}

function supported(ref: HostAccountRef): ref is HostAccountRef & { provider: Provider } {
	return ref.provider === 'github' || ref.provider === 'gitlab';
}

/** Turn a permission failure into what the user has to do about it. */
function permissionHint(ref: HostAccountRef, error: unknown, usage: SshKeyHostUsage | null): Error {
	const status = error instanceof HostApiError ? error.status : 0;
	const message = error instanceof Error ? error.message : String(error);
	if (status !== 401 && status !== 403 && status !== 404) return error instanceof Error ? error : new Error(message);
	if (ref.provider === 'gitlab') {
		return new Error(`This GitLab sign-in cannot manage SSH keys. Connect it again with the "api" permission.`);
	}
	const scope = usage === 'signing' ? 'admin:ssh_signing_key' : usage === 'auth' ? 'admin:public_key' : 'admin:public_key,admin:ssh_signing_key';
	const viaCli = authSourceOf(ref.credentials) === 'cli';
	return new Error(
		viaCli
			? `Your gh login does not allow managing SSH keys yet. Run "gh auth refresh -s ${scope}" in a terminal, then try again.`
			: `This GitHub sign-in does not allow managing SSH keys yet. Sign in again under Settings → Git Accounts (the new sign-in asks for "${scope}"), then try again.`
	);
}

async function remoteKeys(ref: HostAccountRef & { provider: Provider }): Promise<{ auth: RemoteKey[]; signing: RemoteKey[] }> {
	const credentials = await credentialsForUse(ref.account);
	if (ref.provider === 'github') {
		const creds = { token: credentials.token ?? '', baseUrl: credentials.baseUrl };
		const [auth, signing] = await Promise.all([
			githubRequest<RemoteKey[]>(creds, '/user/keys?per_page=100', { noCache: true }),
			githubRequest<RemoteKey[]>(creds, '/user/ssh_signing_keys?per_page=100', { noCache: true })
		]);
		return { auth: auth.data, signing: signing.data };
	}
	const { data } = await gitlabRequest<RemoteKey[]>(credentials, '/user/keys?per_page=100');
	return {
		auth: data.filter((key) => key.usage_type !== 'signing'),
		signing: data.filter((key) => key.usage_type === 'signing' || key.usage_type === 'auth_and_signing')
	};
}

function contains(list: RemoteKey[], identity: string | null): boolean {
	return !!identity && list.some((key) => keyIdentity(key.key) === identity);
}

export const sshKeyHosts = {
	/** Connected GitHub/GitLab accounts, and whether this key is already on each. */
	async accounts(keyId: string): Promise<SshKeyHostAccount[]> {
		const key = sshKeyService.get(keyId);
		if (!key) throw new Error('SSH key not found');
		const identity = keyIdentity(key.publicKey);
		const refs = hostAccounts().filter(supported);
		return Promise.all(
			refs.map(async (ref): Promise<SshKeyHostAccount> => {
				const base = {
					accountId: ref.account.id,
					provider: ref.provider,
					label: ref.credentials.login && !ref.account.label.includes(ref.credentials.login) ? `${ref.account.label} (@${ref.credentials.login})` : ref.account.label,
					host: ref.host
				};
				try {
					const keys = await remoteKeys(ref);
					return {
						...base,
						registeredAs: { auth: contains(keys.auth, identity), signing: contains(keys.signing, identity) },
						statusError: null
					};
				} catch (error) {
					return { ...base, registeredAs: null, statusError: permissionHint(ref, error, null).message };
				}
			})
		);
	},

	async add(keyId: string, accountId: string, usage: SshKeyHostUsage, title?: string): Promise<void> {
		const key = sshKeyService.get(keyId);
		if (!key) throw new Error('SSH key not found');
		if (!key.publicKey) throw new Error('This key has no public half to add');
		const ref = hostAccountById(accountId);
		if (!ref || !supported(ref)) throw new Error('That account cannot take SSH keys from here');
		const name = title?.trim() || `${key.label} (Clopen)`;
		const publicKey = key.publicKey.split(/\s+/).slice(0, 2).join(' ');

		try {
			const credentials = await credentialsForUse(ref.account);
			if (ref.provider === 'github') {
				const creds = { token: credentials.token ?? '', baseUrl: credentials.baseUrl };
				const path = usage === 'signing' ? '/user/ssh_signing_keys' : '/user/keys';
				await githubRequest(creds, path, { method: 'POST', body: { title: name, key: publicKey } });
			} else {
				// GitLab refuses the same key twice, so a key already there for the
				// other purpose is replaced by one entry that does both.
				const existing = (await gitlabRequest<RemoteKey[]>(credentials, '/user/keys?per_page=100')).data.find(
					(remote) => keyIdentity(remote.key) === keyIdentity(publicKey)
				);
				let usageType: RemoteKey['usage_type'] = usage;
				if (existing) {
					if (existing.usage_type === 'auth_and_signing' || existing.usage_type === usage) return;
					usageType = 'auth_and_signing';
					await gitlabRequest(credentials, `/user/keys/${existing.id}`, { method: 'DELETE', text: true });
				}
				await gitlabRequest(credentials, '/user/keys', {
					method: 'POST',
					body: { title: existing?.title ?? name, key: publicKey, usage_type: usageType }
				});
			}
			debug.log('ssh', `Added SSH key "${key.label}" to ${ref.provider} account ${ref.account.label} for ${usage}`);
		} catch (error) {
			if (error instanceof HostApiError && error.status === 422) {
				throw new Error('This account already has this key, or GitHub refused it as used by another account.');
			}
			throw permissionHint(ref, error, usage);
		}
	}
};

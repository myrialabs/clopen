<script lang="ts">
	/**
	 * One key: fingerprints, public key, where it lives, and what to do with it —
	 * add it to GitHub/GitLab, install it on a server, export it to ~/.ssh.
	 */
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Button from '$frontend/components/common/display/Button.svelte';
	import Input from '$frontend/components/common/form/Input.svelte';
	import ProviderMark from '$frontend/components/common/display/ProviderMark.svelte';
	import SshKeyInfo from './SshKeyInfo.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import { sshKeysStore } from '$frontend/stores/features/ssh-keys.svelte';
	import { sshClientStore } from '$frontend/stores/features/ssh-client.svelte';
	import { closeSettingsModal, openSettingsModal, settingsModalState } from '$frontend/stores/ui/settings-modal.svelte';
	import { openSshClientDialog } from '$frontend/stores/ui/quick-panels.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import type { SshKeyDTO, SshKeyHostAccount, SshKeyHostUsage } from '$shared/types/ssh-keys';

	interface Props {
		key: SshKeyDTO;
		onDeleted: () => void;
	}
	const { key, onDeleted }: Props = $props();

	let copiedField = $state<string | null>(null);
	let renaming = $state(false);
	let labelDraft = $state('');
	let actionError = $state('');

	let accounts = $state<SshKeyHostAccount[] | null>(null);
	let accountsLoading = $state(false);
	let adding = $state<string | null>(null);

	let installHostId = $state('');
	let installPassword = $state('');
	let installing = $state(false);
	let installDone = $state('');

	let exportName = $state('');
	let exporting = $state(false);

	let confirmDelete = $state(false);
	let deleting = $state(false);

	const USAGE_LABEL: Record<string, string> = {
		'git-auth': 'Git push',
		'git-signing': 'Commit signing',
		'ssh-host': 'SSH host'
	};

	async function copy(field: string, text: string) {
		if (await copyText(text)) {
			copiedField = field;
			setTimeout(() => (copiedField = null), 1500);
		}
	}

	function downloadPublicKey() {
		const blob = new Blob([`${key.publicKey}\n`], { type: 'text/plain' });
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement('a');
		anchor.href = url;
		anchor.download = `${key.label.replace(/[^A-Za-z0-9._-]+/g, '_') || 'key'}.pub`;
		anchor.click();
		URL.revokeObjectURL(url);
	}

	async function loadAccounts() {
		accountsLoading = true;
		try {
			accounts = await sshKeysStore.hostAccounts(key.id);
		} catch (error) {
			actionError = error instanceof Error ? error.message : 'Could not read connected accounts';
			accounts = [];
		} finally {
			accountsLoading = false;
		}
	}

	async function addTo(account: SshKeyHostAccount, usage: SshKeyHostUsage) {
		actionError = '';
		adding = `${account.accountId}:${usage}`;
		try {
			await sshKeysStore.addToHost(key.id, account.accountId, usage);
			await loadAccounts();
		} catch (error) {
			actionError = error instanceof Error ? error.message : 'Could not add the key';
		} finally {
			adding = null;
		}
	}

	async function saveLabel() {
		actionError = '';
		try {
			await sshKeysStore.update(key.id, { label: labelDraft });
			renaming = false;
		} catch (error) {
			actionError = error instanceof Error ? error.message : 'Could not rename';
		}
	}

	async function toggleAgent() {
		actionError = '';
		try {
			await sshKeysStore.update(key.id, { agentEnabled: !key.agentEnabled });
		} catch (error) {
			actionError = error instanceof Error ? error.message : 'Could not change this';
		}
	}

	async function install() {
		actionError = '';
		installDone = '';
		installing = true;
		try {
			await sshKeysStore.installOnHost(key.id, installHostId, installPassword || undefined);
			const host = sshClientStore.connections.find((c) => c.id === installHostId);
			installDone = `Installed on ${host?.name ?? 'the server'}.`;
			installPassword = '';
		} catch (error) {
			actionError = error instanceof Error ? error.message : 'Could not install the key';
		} finally {
			installing = false;
		}
	}

	async function doExport() {
		actionError = '';
		exporting = true;
		try {
			await sshKeysStore.exportToSshDir(key.id, exportName || undefined);
		} catch (error) {
			actionError = error instanceof Error ? error.message : 'Could not export';
		} finally {
			exporting = false;
		}
	}

	async function doDelete() {
		actionError = '';
		deleting = true;
		try {
			await sshKeysStore.remove(key.id, key.usedBy.length > 0);
			onDeleted();
		} catch (error) {
			actionError = error instanceof Error ? error.message : 'Could not delete';
		} finally {
			deleting = false;
		}
	}

	function openGitAccounts(tab: 'services' | 'identities' = 'services') {
		settingsModalState.gitAccountsTab = tab;
		openSettingsModal('git-identities');
	}

	function openSshClient() {
		closeSettingsModal();
		openSshClientDialog();
	}

	// On GitHub/GitLab as a signing key, but no git account signs with it yet —
	// the step people miss, so it is offered right there.
	const signingRegistered = $derived(accounts?.some((account) => account.registeredAs?.signing) ?? false);
	const signsCommits = $derived(key.usedBy.some((usage) => usage.kind === 'git-signing'));

	onMount(() => {
		void loadAccounts();
		void sshClientStore.list();
	});

</script>

<div class="space-y-4">
	<!-- Name and type -->
	<div class="flex items-center gap-2">
		{#if renaming}
			<input
				bind:value={labelDraft}
				class="flex-1 min-w-0 px-3 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
				onkeydown={(event) => event.key === 'Enter' && saveLabel()}
			/>
			<Button size="sm" onclick={saveLabel}>Save</Button>
			<Button size="sm" variant="ghost" onclick={() => (renaming = false)}>Cancel</Button>
		{:else}
			<span class="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-700 text-slate-600 dark:text-slate-300">{key.typeLabel}</span>
			<span class="text-[11px] text-slate-500 dark:text-slate-400">
				{key.source === 'generated' ? 'Created in Clopen' : 'Imported'}{key.hasPassphrase ? ' · passphrase stored' : ''}
			</span>
			<div class="ml-auto flex items-center gap-1">
				<button
					type="button"
					class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
					onclick={() => {
						labelDraft = key.label;
						renaming = true;
					}}
				>
					<Icon name="lucide:pencil" class="w-3.5 h-3.5" />Rename
				</button>
				<button
					type="button"
					class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20"
					onclick={() => (confirmDelete = true)}
				>
					<Icon name="lucide:trash-2" class="w-3.5 h-3.5" />Delete
				</button>
			</div>
		{/if}
	</div>

	{#if key.usedBy.length > 0}
		<div class="flex flex-wrap items-center gap-1.5 -mt-1">
			<span class="text-xs text-slate-500 dark:text-slate-400">Used by</span>
			{#each key.usedBy as usage (`${usage.kind}:${usage.id}`)}
				<span class="text-[11px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
					{usage.label} · {USAGE_LABEL[usage.kind]}
				</span>
			{/each}
		</div>
	{/if}

	{#if actionError}
		<p class="m-0 px-3 py-2 rounded-lg text-sm bg-rose-50 dark:bg-rose-900/20 text-rose-700 dark:text-rose-300">{actionError}</p>
	{/if}

	<SshKeyInfo
		fingerprintSha256={key.fingerprintSha256}
		fingerprintMd5={key.fingerprintMd5}
		publicKey={key.publicKey}
		publicKeyPath={key.exportedPath ? `${key.exportedPath}.pub` : `${key.keyPath}.pub`}
		privateKeyPath={key.exportedPath ?? key.keyPath}
	/>
	<div class="flex justify-end -mt-2">
		<Button size="sm" variant="ghost" onclick={downloadPublicKey}>
			<Icon name="lucide:download" class="w-3.5 h-3.5 mr-1" />Download .pub
		</Button>
	</div>

	<!-- Agent -->
	<button
		type="button"
		role="switch"
		aria-checked={key.agentEnabled}
		class="flex items-center justify-between w-full gap-3 px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-left hover:bg-slate-50 dark:hover:bg-slate-800/50"
		onclick={toggleAgent}
	>
		<span class="min-w-0">
			<span class="block text-sm font-semibold text-slate-800 dark:text-slate-200">Use in terminals and git</span>
			<span class="block text-xs text-slate-500 dark:text-slate-400">ssh and git inside Clopen can use this key.</span>
		</span>
		<span class="relative shrink-0 w-9 h-5 rounded-full transition-colors {key.agentEnabled ? 'bg-violet-600' : 'bg-slate-300 dark:bg-slate-600'}">
			<span class="absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform {key.agentEnabled ? 'translate-x-4' : ''}"></span>
		</span>
	</button>

	<!-- GitHub / GitLab -->
	<section class="space-y-2">
		<div class="flex items-center justify-between">
			<div>
				<h4 class="m-0 text-sm font-semibold text-slate-800 dark:text-slate-200">Add to GitHub or GitLab</h4>
				<p class="m-0 text-xs text-slate-500 dark:text-slate-400">Login: push and pull over SSH. Signing: commits show as Verified.</p>
			</div>
			<button type="button" class="shrink-0 p-1 text-slate-500 hover:text-violet-600" title="Check again" aria-label="Check again" onclick={loadAccounts} disabled={accountsLoading}>
				<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5 {accountsLoading ? 'animate-spin' : ''}" />
			</button>
		</div>
		{#if accounts === null}
			<p class="m-0 text-xs text-slate-500">Checking connected accounts…</p>
		{:else if accounts.length === 0}
			<div class="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-3 space-y-2">
				<div class="flex flex-wrap gap-2">
					<Button size="sm" variant="outline" onclick={openGitAccounts}>
						<Icon name="lucide:github" class="w-3.5 h-3.5 mr-1" />Connect an account
					</Button>
					<a
						href="https://github.com/settings/ssh/new"
						target="_blank"
						rel="noopener noreferrer"
						class="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-semibold rounded-md text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
						onclick={() => copy('public', key.publicKey)}
					>
						<Icon name="lucide:external-link" class="w-3.5 h-3.5" />Copy and open github.com
					</a>
				</div>
			</div>
		{:else}
			<div class="space-y-2">
				{#each accounts as account (account.accountId)}
					<div class="flex flex-wrap items-center gap-2 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700">
						<ProviderMark provider={account.provider} />
						<div class="flex-1 min-w-0">
							<p class="m-0 text-sm font-semibold text-slate-800 dark:text-slate-200 truncate">{account.label}</p>
							<p class="m-0 text-[11px] text-slate-500">{account.host}</p>
						</div>
						{#each [{ usage: 'auth', label: 'Login' }, { usage: 'signing', label: 'Signing' }] as option (option.usage)}
							{@const done = account.registeredAs?.[option.usage as SshKeyHostUsage] ?? false}
							{#if done}
								<span class="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-md bg-emerald-50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-300">
									<Icon name="lucide:check" class="w-3.5 h-3.5" />{option.label}
								</span>
							{:else}
								<Button
									size="sm"
									variant="outline"
									loading={adding === `${account.accountId}:${option.usage}`}
									disabled={adding !== null}
									onclick={() => addTo(account, option.usage as SshKeyHostUsage)}
								>
									<Icon name="lucide:plus" class="w-3.5 h-3.5 mr-1" />{option.label}
								</Button>
							{/if}
						{/each}
						{#if account.statusError}
							<p class="basis-full m-0 text-[11px] text-amber-600 dark:text-amber-400">{account.statusError}</p>
						{/if}
					</div>
				{/each}
				{#if signingRegistered && !signsCommits}
					<div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-900/15">
						<span class="text-xs text-amber-800 dark:text-amber-300">No git account signs commits with this key yet.</span>
						<Button size="sm" variant="outline" onclick={() => openGitAccounts('identities')}>Turn on signing</Button>
					</div>
				{/if}
			</div>
		{/if}
	</section>

	<!-- Install on a server -->
	<section class="space-y-2">
		<div>
			<h4 class="m-0 text-sm font-semibold text-slate-800 dark:text-slate-200">Install on a server</h4>
			<p class="m-0 text-xs text-slate-500 dark:text-slate-400">Log in to the server with this key instead of a password.</p>
		</div>
		{#if sshClientStore.connections.length === 0}
			<Button size="sm" variant="outline" onclick={openSshClient}>
				<Icon name="lucide:plus" class="w-3.5 h-3.5 mr-1" />Add a server in SSH Client
			</Button>
		{:else}
			<div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
				<select
					bind:value={installHostId}
					class="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
				>
					<option value="">Choose a host…</option>
					{#each sshClientStore.connections as connection (connection.id)}
						<option value={connection.id}>{connection.name} ({connection.username}@{connection.host})</option>
					{/each}
				</select>
				<Input bind:value={installPassword} type="password" placeholder="Server password, if not saved" />
			</div>
			<div class="flex items-center gap-2">
				<Button size="sm" variant="outline" disabled={!installHostId || installing} loading={installing} onclick={install}>
					<Icon name="lucide:server" class="w-3.5 h-3.5 mr-1" />Install key
				</Button>
			</div>
			{#if installDone}
				<p class="m-0 text-xs text-emerald-600 dark:text-emerald-400">{installDone}</p>
			{/if}
		{/if}
	</section>

	<!-- Export -->
	<section class="space-y-2">
		<div>
			<h4 class="m-0 text-sm font-semibold text-slate-800 dark:text-slate-200">Export to ~/.ssh</h4>
			<p class="m-0 text-xs text-slate-500 dark:text-slate-400">Only for apps outside Clopen.</p>
		</div>
		<div class="flex items-center gap-2">
			<input
				bind:value={exportName}
				placeholder="id_ed25519_{key.label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}"
				class="flex-1 min-w-0 px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
			/>
			<Button size="sm" variant="outline" loading={exporting} disabled={exporting} onclick={doExport}>Export</Button>
		</div>
	</section>
</div>

<Dialog
	isOpen={confirmDelete}
	onClose={() => (confirmDelete = false)}
	type="error"
	title="Delete this key?"
	message={key.usedBy.length > 0
		? `"${key.label}" is used by ${key.usedBy.map((u) => u.label).join(', ')}. They will need another key.`
		: `"${key.label}" will be removed from Clopen. Servers and sites that trust it are not changed.`}
	confirmText="Delete"
	onConfirm={doDelete}
/>

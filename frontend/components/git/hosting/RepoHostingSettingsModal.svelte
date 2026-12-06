<script lang="ts">
	/**
	 * This repository's hosting settings — opened from the Git panel, because
	 * they belong to the project on screen, not to the app. Settings → Git
	 * Hosting stays global: accounts only.
	 *
	 * Two things live here:
	 *
	 *   - Which repository, through which account. Both are read off the
	 *     remotes; either can be pinned. The account when two accounts reach
	 *     the same service (personal and work), the repository when issues and
	 *     pull requests live somewhere the remotes do not point (a monorepo).
	 *     A pin is the exception, so it says it is one and offers the way back.
	 *   - What opening an item does — branch naming and the optional state
	 *     transitions.
	 */
	import Button from '$frontend/components/common/display/Button.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import ProviderMark from '$frontend/components/common/display/ProviderMark.svelte';
	import RepoBehaviourForm from '$frontend/components/git/hosting/RepoBehaviourForm.svelte';
	import { gitHostingStore } from '$frontend/stores/features/git-hosting.svelte';
	import { openHostConnect } from '$frontend/stores/ui/host-connect.svelte';
	import type { HostAccount } from '$shared/types/git-hosting';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
	}

	const { isOpen, onClose }: Props = $props();

	const repo = $derived(gitHostingStore.repo);
	const account = $derived(gitHostingStore.account);
	/** Accounts that can read this service: the only sensible choices for the pin. */
	const sameService = $derived(
		repo ? gitHostingStore.accounts.filter((entry) => entry.provider === repo.home.provider && entry.host === repo.home.host) : []
	);

	/** "GitHub (ArgaFairuz) · @ArgaFairuz" said the login twice; the label already carries it when it does. */
	function accountName(entry: HostAccount): string {
		if (!entry.login || entry.label.toLowerCase().includes(entry.login.toLowerCase())) return entry.label;
		return `${entry.label} · @${entry.login}`;
	}

	let locatorDraft = $state('');
	let accountDraft = $state('');
	let saving = $state(false);

	$effect(() => {
		if (!isOpen || !repo) return;
		locatorDraft = repo.home.locator;
		accountDraft = repo.pin?.accountId ?? '';
	});

	const changed = $derived(
		!!repo && (locatorDraft.trim() !== repo.home.locator || accountDraft !== (repo.pin?.accountId ?? ''))
	);

	async function savePin() {
		if (!repo || !locatorDraft.trim()) return;
		saving = true;
		try {
			// An unchanged repository is not a new pin — storing what the remotes
			// already give would stop the project following them later.
			const locator = locatorDraft.trim();
			await gitHostingStore.pin({
				accountId: accountDraft || null,
				locator: locator === repo.home.locator ? (repo.pin?.locator ?? null) : locator
			});
		} finally {
			saving = false;
		}
	}

	async function followRemotes() {
		saving = true;
		try {
			await gitHostingStore.pin(null);
		} finally {
			saving = false;
		}
	}
</script>

<Modal {isOpen} {onClose} title="Repository settings" size="md">
	{#snippet children()}
		<div class="space-y-5 text-sm">
			{#if repo}
				<div class="space-y-1.5">
					<div class="flex items-center gap-2 text-xs text-slate-500">
						<ProviderMark provider={repo.home.provider} size="w-4 h-4" />
						<span class="flex-1 min-w-0 truncate font-mono text-slate-700 dark:text-slate-300">{repo.home.locator}</span>
						{#if account && gitHostingStore.problem?.kind === 'sign-in'}
							<!-- Only when the sign-in is actually broken: offered on a working
							     account it read as a warning that something was wrong. -->
							<button
								type="button"
								class="shrink-0 bg-transparent border-none p-0 text-xs text-violet-600 dark:text-violet-400 cursor-pointer"
								onclick={() => openHostConnect({ provider: account.provider, accountId: account.accountId })}
							>
								Sign in again
							</button>
						{/if}
					</div>
					{#if repo.isFork}
						<p class="flex items-center gap-1.5 m-0 text-[11px] text-slate-500">
							<Icon name="lucide:git-fork" class="w-3.5 h-3.5 shrink-0" />
							Your branches go to <span class="font-mono">{repo.push.locator}</span>; issues and pull requests are read from
							<span class="font-mono">{repo.home.locator}</span>.
						</p>
					{/if}
				</div>

				<div class="space-y-1.5">
					<span class="block text-xs font-medium text-slate-700 dark:text-slate-300">Read through</span>
					{#if sameService.length > 1 || repo.pin?.accountId}
						<!-- A choice only exists with two accounts on this service (personal
						     and work). With one, "automatic" and that account are the same
						     thing, and offering both read as two different options. -->
						<select
							class="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500"
							value={accountDraft}
							onchange={(event) => (accountDraft = event.currentTarget.value)}
						>
							<option value="">
								Automatic — matched from the remote's owner{!repo.pin?.accountId && account ? ` (now ${accountName(account)})` : ''}
							</option>
							{#each sameService as entry (entry.accountId)}
								<option value={entry.accountId}>Always {accountName(entry)}</option>
							{/each}
						</select>
					{:else if account}
						<p class="m-0 text-sm text-slate-700 dark:text-slate-300">{accountName(account)}</p>
						<p class="m-0 text-[11px] text-slate-500">The only {account.providerName} account connected. Connect another to choose between them.</p>
					{:else}
						<p class="m-0 text-[11px] text-slate-500">No {repo.home.host} account is connected.</p>
					{/if}
				</div>

				<div class="space-y-1.5">
					<span class="block text-xs font-medium text-slate-700 dark:text-slate-300">Issues and pull requests come from</span>
					<input
						class="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500"
						bind:value={locatorDraft}
						list="repo-hosting-locators"
						placeholder="owner/repository"
					/>
					<datalist id="repo-hosting-locators">
						{#each repo.candidates as locator (locator)}<option value={locator}></option>{/each}
					</datalist>
					<p class="m-0 text-[11px] text-slate-500">
						{#if repo.source === 'pinned'}
							Pinned here — it no longer follows the remotes.
						{:else}
							Read from the remotes, and follows them when they change.
						{/if}
						Pin a repository only when this project's issues live somewhere else.
					</p>
				</div>

				<div class="flex items-center justify-end gap-2">
					{#if repo.source === 'pinned'}
						<Button variant="ghost" size="sm" disabled={saving} onclick={followRemotes}>Follow the remotes</Button>
					{/if}
					<Button size="sm" loading={saving} disabled={!changed || !locatorDraft.trim()} onclick={savePin}>Save</Button>
				</div>

				{#if gitHostingStore.hasItems}
					<div class="pt-4 border-t border-slate-200 dark:border-slate-800">
						<p class="m-0 mb-3 text-xs font-semibold text-slate-500">Opening an item in a worktree</p>
						<RepoBehaviourForm />
					</div>
				{/if}
			{:else}
				<p class="m-0 text-xs text-slate-500">No remote of this repository is on a service Clopen knows.</p>
			{/if}
		</div>
	{/snippet}
	{#snippet footer()}
		<Button variant="ghost" onclick={onClose}>Close</Button>
	{/snippet}
</Modal>

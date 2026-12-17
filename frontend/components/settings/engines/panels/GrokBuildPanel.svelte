<script lang="ts">
	import { settingsModalState, clearAccountFix } from '$frontend/stores/ui/settings-modal.svelte';
	import AccountQuotaBadge from '$frontend/components/usage/AccountQuotaBadge.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import ws from '$frontend/utils/ws';
	import { isDarkMode } from '$frontend/utils/theme';
	import { ENGINES } from '$shared/constants/engines';
	import { grokBuildAccountsStore, type GrokBuildAccountItem } from '$frontend/stores/features/grok-build-accounts.svelte';
	import { modelStore } from '$frontend/stores/features/models.svelte';
	import { showSuccess } from '$frontend/stores/ui/notification.svelte';
	import AccountEditForm from '../AccountEditForm.svelte';
	import AccountField from '../AccountField.svelte';
	import type { GrokBuildStatus } from './panel-types';

	interface Props {
		status: GrokBuildStatus | null;
		isLoading: boolean;
		onRefreshStatus: () => Promise<void> | void;
	}
	const { status, isLoading, onRefreshStatus }: Props = $props();

	const grokBuildStatus = $derived(status);
	const isLoadingGrokBuildStatus = $derived(isLoading);
	const refreshGrokBuildStatus = () => onRefreshStatus();
	const grokBuildEngine = ENGINES.find(e => e.type === 'grok-build')!;
	const grokBuildAccounts = $derived(grokBuildAccountsStore.accounts);

	// Grok Build add-account flow (paste API key)
	type GrokBuildAddStep = 'idle' | 'editing' | 'saving' | 'success' | 'error';
	let grokBuildAddStep = $state<GrokBuildAddStep>('idle');
	let grokBuildAddName = $state('');
	let grokBuildAddKey = $state('');
	let grokBuildAddError = $state('');

	// Grok Build rename / edit (name + optional new key)
	let grokBuildRenamingId = $state<number | null>(null);
	let grokBuildRenameValue = $state('');
	let grokBuildRenameKey = $state('');

	// Grok Build delete confirmation
	let grokBuildDeleteDialogOpen = $state(false);
	let grokBuildDeleteTargetId = $state<number | null>(null);

	function startGrokBuildAdd() {
		grokBuildAddStep = 'editing';
		grokBuildAddName = '';
		grokBuildAddKey = '';
		grokBuildAddError = '';
	}

	async function submitGrokBuildAdd() {
		if (!grokBuildAddName.trim() || !grokBuildAddKey.trim()) return;
		grokBuildAddStep = 'saving';
		grokBuildAddError = '';
		try {
			await ws.http('engine:grok-build-accounts-add', {
				name: grokBuildAddName.trim(),
				apiKey: grokBuildAddKey.trim()
			});
			grokBuildAddStep = 'success';
			await grokBuildAccountsStore.refresh();
			await refreshGrokBuildStatus();
			await modelStore.refreshModels('grok-build');
		} catch (error: any) {
			grokBuildAddError = error?.message || 'Failed to add account';
			grokBuildAddStep = 'error';
		}
	}

	function cancelGrokBuildAdd() {
		grokBuildAddStep = 'idle';
		grokBuildAddName = '';
		grokBuildAddKey = '';
		grokBuildAddError = '';
	}

	async function switchGrokBuildAccount(id: number) {
		try {
			await ws.http('engine:grok-build-accounts-switch', { id });
			await grokBuildAccountsStore.refresh();
			await refreshGrokBuildStatus();
			await modelStore.refreshModels('grok-build');
		} catch {
			// Ignore
		}
	}

	function confirmDeleteGrokBuildAccount(id: number) {
		grokBuildDeleteTargetId = id;
		grokBuildDeleteDialogOpen = true;
	}

	async function deleteGrokBuildAccount() {
		if (grokBuildDeleteTargetId === null) return;
		try {
			await ws.http('engine:grok-build-accounts-delete', { id: grokBuildDeleteTargetId });
			await grokBuildAccountsStore.refresh();
			await refreshGrokBuildStatus();
		} catch {
			// Ignore
		}
	}

	function startGrokBuildRename(account: GrokBuildAccountItem) {
		grokBuildRenamingId = account.id;
		grokBuildRenameValue = account.name;
		grokBuildRenameKey = '';
	}

	async function submitGrokBuildRename() {
		if (grokBuildRenamingId === null || !grokBuildRenameValue.trim()) return;
		const id = grokBuildRenamingId;
		try {
			await ws.http('engine:grok-build-accounts-rename', { id, name: grokBuildRenameValue.trim() });
			const apiKey = grokBuildRenameKey.trim();
			if (apiKey) await ws.http('engine:grok-build-accounts-update-key', { id, apiKey });
			grokBuildRenamingId = null;
			grokBuildRenameValue = '';
			grokBuildRenameKey = '';
			await grokBuildAccountsStore.refresh();
		} catch {
			// Ignore
		}
	}

	function cancelGrokBuildRename() {
		grokBuildRenamingId = null;
		grokBuildRenameValue = '';
		grokBuildRenameKey = '';
	}

	// "Sign in again" / "Update key" from a usage card or badge: open this
	// account's edit form with the fix already started.
	function fixAccount(account: GrokBuildAccountItem) {
		startGrokBuildRename(account);
	}

	$effect(() => {
		const fix = settingsModalState.accountFix;
		if (!fix || fix.engine !== 'grok-build') return;
		const account = grokBuildAccounts.find(a => a.id === fix.accountId);
		if (!account) return;
		clearAccountFix();
		fixAccount(account);
	});
</script>

<!-- Grok Build Card -->
<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 overflow-hidden">
	<!-- Card Header -->
	<div class="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-700/50">
		<div class="flex items-center gap-3">
			<div class="flex items-center justify-center [&>svg]:w-6 [&>svg]:h-6">
				{@html isDarkMode() ? grokBuildEngine.icon.dark : grokBuildEngine.icon.light}
			</div>
			<div>
				<h3 class="font-semibold text-slate-900 dark:text-slate-100">{grokBuildEngine.name}</h3>
				<p class="text-xs text-slate-500 dark:text-slate-400">{grokBuildEngine.description} · formerly Cursor</p>
			</div>
		</div>
	</div>

	<!-- Card Body -->
	<div class="px-5 py-4">
		{#if isLoadingGrokBuildStatus}
			<div class="flex items-center justify-center py-8">
				<Icon name="lucide:loader" class="w-6 h-6 animate-spin text-slate-400" />
			</div>
		{:else if grokBuildStatus}
			<div class="space-y-5">
				<!-- Providers Section -->
				<div class="space-y-3">
					<div class="flex items-center justify-between">
						<h4 class="text-sm font-semibold text-slate-700 dark:text-slate-300">Providers</h4>
						<span class="text-xs text-slate-500">1 provider</span>
					</div>

					<!-- Grok Build provider (pre-seeded) -->
					<div class="rounded-lg border border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-800/80 overflow-hidden">
						<!-- Provider header -->
						<div class="flex items-center justify-between px-3.5 py-2.5 border-b border-slate-200 dark:border-slate-700/50">
							<div class="flex items-center gap-2 min-w-0">
								<span class="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">Grok Build</span>
								<span class="text-2xs text-slate-400">grok-build</span>
								<span class="inline-flex items-center px-2 py-0.5 rounded-full text-3xs font-semibold bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300">Built-in</span>
							</div>
						</div>

						<!-- Accounts list -->
						<div class="px-3.5 py-2.5 space-y-2">
							{#if grokBuildAccounts.length === 0}
								<p class="text-xs text-slate-500 italic">No accounts</p>
							{:else}
								{#each grokBuildAccounts as account (account.id)}
									<div class="rounded-lg border border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-800/80 {account.isActive ? 'ring-1 ring-violet-500/40' : ''}">
										<div class="flex items-center justify-between px-3.5 py-2.5">
											<div class="w-full flex items-center gap-2.5 min-w-0">
												<Icon name="lucide:key" class="w-4 h-4 shrink-0 text-slate-400" />
												<div class="flex items-center gap-2 min-w-0">
													<span class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{account.name}</span>
													{#if account.isActive}
														<span class="inline-flex items-center px-2 py-0.5 rounded-full text-3xs font-semibold bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300">Active</span>
													{/if}
													<AccountQuotaBadge engine="grok-build" accountId={account.id} onFix={() => fixAccount(account)} />
												</div>
											</div>
											<div class="flex items-center gap-1">
												{#if !account.isActive}
													<button type="button" class="flex p-1.5 rounded-md text-slate-400 hover:text-violet-600 hover:bg-violet-50 dark:hover:bg-violet-900/20 transition-colors" onclick={() => switchGrokBuildAccount(account.id)} title="Switch to this account">
														<Icon name="lucide:arrow-right-left" class="w-3.5 h-3.5" />
													</button>
												{/if}
												<button type="button" class="flex p-1.5 rounded-md {grokBuildRenamingId === account.id ? 'text-violet-600 bg-violet-50 dark:bg-violet-900/20' : 'text-slate-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/20'} transition-colors" onclick={() => grokBuildRenamingId === account.id ? cancelGrokBuildRename() : startGrokBuildRename(account)} title="Edit account">
													<Icon name="lucide:pencil" class="w-3.5 h-3.5" />
												</button>
												<button type="button" class="flex p-1.5 rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors" onclick={() => confirmDeleteGrokBuildAccount(account.id)} title="Delete account">
													<Icon name="lucide:trash-2" class="w-3.5 h-3.5" />
												</button>
											</div>
										</div>
										{#if grokBuildRenamingId === account.id}
											<AccountEditForm onSave={submitGrokBuildRename} onCancel={cancelGrokBuildRename} saveDisabled={!grokBuildRenameValue.trim()}>
												<AccountField label="Account name" bind:value={grokBuildRenameValue} />
												<AccountField label="API key" secret hint="(leave blank to keep)" bind:value={grokBuildRenameKey} />
											</AccountEditForm>
										{/if}
									</div>
								{/each}
							{/if}

							<!-- Add Account Flow (paste API key) -->
							<div class="pt-1">
								{#if grokBuildAddStep === 'idle'}
									<button
										type="button"
										class="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-dashed border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:border-violet-400 hover:text-violet-600 dark:hover:text-violet-400 transition-colors w-full justify-center"
										onclick={startGrokBuildAdd}
									>
										<Icon name="lucide:plus" class="w-4 h-4" />
										Add Account
									</button>
								{:else if grokBuildAddStep === 'editing'}
									<div class="space-y-3 p-4 rounded-lg border border-violet-200 dark:border-violet-800/50 bg-violet-50/50 dark:bg-violet-900/10">
										<div class="flex items-center gap-2 text-xs font-medium text-violet-600 dark:text-violet-400">
											<Icon name="lucide:key" class="w-3.5 h-3.5" />
											Add a Grok Build API key
										</div>

										<div class="text-xs text-slate-600 dark:text-slate-400 space-y-1.5">
											<p>Create an API key from your Grok Build dashboard:</p>
											<ol class="list-decimal list-inside space-y-0.5 pl-1">
												<li>Open <a href="https://grok.com/dashboard/api-keys" target="_blank" rel="noopener noreferrer" class="text-violet-600 dark:text-violet-400 hover:underline">grok.com/dashboard/api-keys</a></li>
												<li>Create a <span class="font-medium">user API key</span> (or a team service-account key)</li>
												<li>Copy the key and paste it below</li>
											</ol>
										</div>

										<div class="space-y-2">
											<input
												type="text"
												bind:value={grokBuildAddName}
												placeholder="Account name (e.g. Personal, Work)"
												class="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-500/40 focus:border-violet-500"
											/>
											<input
												type="text"
												bind:value={grokBuildAddKey}
												placeholder="key_…"
												class="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-500/40 focus:border-violet-500"
											/>
										</div>

										<div class="flex gap-2">
											<button
												type="button"
												class="flex-1 flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-violet-600 text-white hover:bg-violet-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
												onclick={submitGrokBuildAdd}
												disabled={!grokBuildAddName.trim() || !grokBuildAddKey.trim()}
											>
												<Icon name="lucide:plus" class="w-4 h-4" />
												Save
											</button>
											<button
												type="button"
												class="px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
												onclick={cancelGrokBuildAdd}
											>
												Cancel
											</button>
										</div>
									</div>
								{:else if grokBuildAddStep === 'saving'}
									<div class="p-4 rounded-lg border border-violet-200 dark:border-violet-800/50 bg-violet-50/50 dark:bg-violet-900/10">
										<div class="flex items-center justify-center gap-2 text-sm text-slate-500">
											<Icon name="lucide:loader" class="w-4 h-4 animate-spin" />
											<span>Validating key...</span>
										</div>
									</div>
								{:else if grokBuildAddStep === 'success'}
									<div class="flex items-center gap-2 p-3 rounded-lg bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800/50">
										<Icon name="lucide:circle-check" class="w-5 h-5 text-green-600 dark:text-green-400" />
										<span class="text-sm text-green-700 dark:text-green-300">Account added successfully!</span>
										<button type="button" class="ml-auto text-xs text-green-600 dark:text-green-400 hover:underline" onclick={cancelGrokBuildAdd}>Dismiss</button>
									</div>
								{:else if grokBuildAddStep === 'error'}
									<div class="space-y-3">
										<div class="flex items-center gap-2 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/50">
											<Icon name="lucide:circle-alert" class="w-5 h-5 shrink-0 text-red-600 dark:text-red-400" />
											<span class="text-sm text-red-700 dark:text-red-300">{grokBuildAddError}</span>
										</div>
										<button
											type="button"
											class="flex items-center justify-center gap-2 w-full px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
											onclick={() => { grokBuildAddStep = 'editing'; }}
										>
											<Icon name="lucide:rotate-ccw" class="w-4 h-4" />
											Try Again
										</button>
									</div>
								{/if}
							</div>
						</div>
					</div>
				</div>
			</div>
		{/if}
	</div>
</div>

<Dialog
	bind:isOpen={grokBuildDeleteDialogOpen}
	onClose={() => { grokBuildDeleteDialogOpen = false; grokBuildDeleteTargetId = null; }}
	type="error"
	title="Delete Account"
	message="Are you sure you want to delete this Grok Build account? This action cannot be undone."
	confirmText="Delete"
	cancelText="Cancel"
	onConfirm={deleteGrokBuildAccount}
/>

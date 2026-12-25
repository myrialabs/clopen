<script lang="ts">
	/**
	 * Settings → SSH Keys.
	 *
	 * Keys Clopen keeps (generated or imported) and, read-only, the keys already in
	 * this machine's ~/.ssh — so nobody needs `ssh-keygen` or `cat ~/.ssh/*.pub`
	 * to find or make one. A key is used by Git Accounts, SSH Client hosts and
	 * the Clopen agent.
	 */
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Button from '$frontend/components/common/display/Button.svelte';
	import Input from '$frontend/components/common/form/Input.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import SshKeyDetail from './SshKeyDetail.svelte';
	import SshKeyInfo from './SshKeyInfo.svelte';
	import { sshKeysStore } from '$frontend/stores/features/ssh-keys.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import type { MachineSshKey, SshKeyType } from '$shared/types/ssh-keys';

	const keys = $derived(sshKeysStore.keys);
	const machineKeys = $derived(sshKeysStore.machineKeys);
	const agent = $derived(sshKeysStore.agent);

	let openKeyId = $state<string | null>(null);
	let openMachineKey = $state<MachineSshKey | null>(null);
	const openKey = $derived(keys.find((key) => key.id === openKeyId) ?? null);

	let mode = $state<'generate' | 'import' | 'import-file' | null>(null);
	let busy = $state(false);
	let formError = $state('');
	let copiedPath = $state<string | null>(null);

	let draft = $state({
		label: '',
		type: 'ed25519' as SshKeyType,
		comment: '',
		privateKey: '',
		passphrase: '',
		path: ''
	});

	const TYPES: { value: SshKeyType; label: string; hint: string }[] = [
		{ value: 'ed25519', label: 'ED25519', hint: 'Recommended — works with GitHub, GitLab and modern servers.' },
		{ value: 'rsa', label: 'RSA 4096', hint: 'For old servers that do not accept ED25519.' },
		{ value: 'ecdsa', label: 'ECDSA', hint: 'Only when a system asks for ECDSA.' }
	];

	function startGenerate() {
		draft = { label: '', type: 'ed25519', comment: '', privateKey: '', passphrase: '', path: '' };
		formError = '';
		mode = 'generate';
	}

	function startImport() {
		draft = { label: '', type: 'ed25519', comment: '', privateKey: '', passphrase: '', path: '' };
		formError = '';
		mode = 'import';
	}

	function startImportFile(machineKey: MachineSshKey) {
		const fileName = machineKey.privateKeyPath?.split(/[\\/]/).pop() ?? 'key';
		draft = {
			label: machineKey.comment || fileName,
			type: 'ed25519',
			comment: '',
			privateKey: '',
			passphrase: '',
			path: machineKey.privateKeyPath ?? ''
		};
		formError = '';
		mode = 'import-file';
	}

	async function submit() {
		formError = '';
		busy = true;
		try {
			const key =
				mode === 'generate'
					? await sshKeysStore.generate({
							label: draft.label.trim(),
							type: draft.type,
							...(draft.comment.trim() && { comment: draft.comment.trim() })
						})
					: mode === 'import'
						? await sshKeysStore.importKey({
								label: draft.label.trim(),
								privateKey: draft.privateKey,
								...(draft.passphrase && { passphrase: draft.passphrase })
							})
						: await sshKeysStore.importFile(draft.path, draft.label.trim(), draft.passphrase || undefined);
			mode = null;
			openKeyId = key.id;
		} catch (error) {
			formError = error instanceof Error ? error.message : 'Something went wrong';
		} finally {
			busy = false;
		}
	}

	async function copyMachineKey(machineKey: MachineSshKey) {
		if (await copyText(machineKey.publicKey)) {
			copiedPath = machineKey.publicKeyPath;
			setTimeout(() => (copiedPath = null), 1500);
		}
	}

	onMount(() => {
		void sshKeysStore.refresh(true);
		void sshKeysStore.refreshMachine();
	});
</script>

<div class="space-y-5">
	<div class="flex items-start justify-between gap-3">
		<div>
			<h3 class="text-base font-bold text-slate-900 dark:text-slate-100">SSH Keys</h3>
			<p class="text-sm text-slate-500 dark:text-slate-400 mt-0.5">Keys for GitHub, GitLab and servers.</p>
		</div>
		{#if agent}
			<span
				class="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300"
			>
				<span class="w-2 h-2 rounded-full {agent.running ? 'bg-emerald-500' : 'bg-amber-500'}"></span>
				{agent.running ? 'Agent running' : 'Agent off'}
			</span>
		{/if}
	</div>

	<div class="flex items-center justify-between gap-3">
		<h4 class="m-0 text-sm font-semibold text-slate-800 dark:text-slate-200">In Clopen</h4>
		<div class="flex shrink-0 gap-2">
			<Button variant="outline" size="sm" onclick={startImport}>
				<Icon name="lucide:upload" class="w-3.5 h-3.5 mr-1" />Import
			</Button>
			<Button size="sm" onclick={startGenerate}>
				<Icon name="lucide:plus" class="w-3.5 h-3.5 mr-1" />New key
			</Button>
		</div>
	</div>

	{#if keys.length === 0}
		<div class="flex flex-col items-center gap-2 py-8 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-center">
			<Icon name="lucide:key-round" class="w-6 h-6 text-slate-400" />
			<p class="m-0 text-sm text-slate-600 dark:text-slate-300">No key yet</p>
		</div>
	{:else}
		<div class="space-y-2">
			{#each keys as key (key.id)}
				<button
					type="button"
					class="flex items-center gap-3 w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50 dark:bg-slate-800/50 hover:border-violet-400 text-left"
					onclick={() => (openKeyId = key.id)}
				>
					<span class="flex items-center justify-center w-8 h-8 shrink-0 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400">
						<Icon name="lucide:key-round" class="w-4 h-4" />
					</span>
					<span class="flex-1 min-w-0">
						<span class="flex items-center gap-1.5 min-w-0">
							<span class="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">{key.label}</span>
							<span class="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-700 text-slate-600 dark:text-slate-300">{key.typeLabel}</span>
							{#if key.agentEnabled}
								<span class="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300">Terminals & git</span>
							{/if}
						</span>
						<span class="block text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">{key.fingerprintSha256 || 'fingerprint unavailable'}</span>
						{#if key.usedBy.length > 0}
							<span class="block text-[11px] text-slate-500 dark:text-slate-400 truncate">Used by {key.usedBy.map((u) => u.label).join(', ')}</span>
						{/if}
					</span>
					<Icon name="lucide:chevron-right" class="w-4 h-4 shrink-0 text-slate-400" />
				</button>
			{/each}
		</div>
	{/if}

	<!-- The machine's own keys -->
	<div class="space-y-2">
		<div class="flex items-center justify-between">
			<h4 class="m-0 text-sm font-semibold text-slate-800 dark:text-slate-200">In ~/.ssh</h4>
			<button type="button" class="text-xs text-slate-500 hover:text-violet-600" title="Read ~/.ssh again" aria-label="Read ~/.ssh again" onclick={() => sshKeysStore.refreshMachine()}>
				<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5" />
			</button>
		</div>
		{#if machineKeys.length === 0}
			<p class="m-0 text-xs text-slate-500 dark:text-slate-400">None found.</p>
		{:else}
			{#each machineKeys as machineKey (machineKey.publicKeyPath)}
				<div class="flex items-center gap-3 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700/80 hover:border-violet-400">
					<Icon name="lucide:file-key" class="w-4 h-4 shrink-0 text-slate-400" />
					<button type="button" class="flex-1 min-w-0 text-left" onclick={() => (openMachineKey = machineKey)}>
						<p class="m-0 flex items-center gap-1.5 text-sm text-slate-800 dark:text-slate-200 min-w-0">
							<span class="font-mono truncate">{machineKey.publicKeyPath.split(/[\\/]/).pop()}</span>
							<span class="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-700 text-slate-600 dark:text-slate-300">{machineKey.typeLabel}</span>
						</p>
						<p class="m-0 text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
							{machineKey.fingerprintSha256}{machineKey.comment ? ` · ${machineKey.comment}` : ''}
						</p>
					</button>
					<Button size="sm" variant="ghost" onclick={() => copyMachineKey(machineKey)}>
						<Icon name={copiedPath === machineKey.publicKeyPath ? 'lucide:check' : 'lucide:copy'} class="w-3.5 h-3.5 mr-1" />Copy
					</Button>
					{#if machineKey.importedAs}
						<button type="button" class="text-[11px] text-emerald-600 dark:text-emerald-400 hover:underline" onclick={() => (openKeyId = machineKey.importedAs)}>
							In Clopen
						</button>
					{:else if machineKey.privateKeyPath}
						<Button size="sm" variant="outline" onclick={() => startImportFile(machineKey)}>Import</Button>
					{/if}
				</div>
			{/each}
		{/if}
	</div>
</div>

<!-- One key -->
<Modal isOpen={openKey !== null} onClose={() => (openKeyId = null)} title={openKey?.label ?? ''} size="lg">
	{#if openKey}
		{#key openKey.id}
			<SshKeyDetail key={openKey} onDeleted={() => (openKeyId = null)} />
		{/key}
	{/if}
</Modal>

<!-- A key in ~/.ssh -->
<Modal isOpen={openMachineKey !== null} onClose={() => (openMachineKey = null)} title={openMachineKey?.publicKeyPath.split(/[\\/]/).pop() ?? ''} size="lg">
	{#if openMachineKey}
		{@const machineKey = openMachineKey}
		<SshKeyInfo
			fingerprintSha256={machineKey.fingerprintSha256}
			fingerprintMd5={machineKey.fingerprintMd5}
			publicKey={machineKey.publicKey}
			publicKeyPath={machineKey.publicKeyPath}
			privateKeyPath={machineKey.privateKeyPath}
		/>
	{/if}
	{#snippet footer()}
		{#if openMachineKey?.privateKeyPath && !openMachineKey.importedAs}
			{@const machineKey = openMachineKey}
			<div class="flex justify-end">
				<Button
					onclick={() => {
						openMachineKey = null;
						startImportFile(machineKey);
					}}
				>
					<Icon name="lucide:upload" class="w-3.5 h-3.5 mr-1" />Import to Clopen
				</Button>
			</div>
		{/if}
	{/snippet}
</Modal>

<!-- Create / import -->
<Modal
	isOpen={mode !== null}
	onClose={() => (mode = null)}
	title={mode === 'generate' ? 'New SSH key' : mode === 'import' ? 'Import a private key' : 'Import from ~/.ssh'}
	size="md"
>
	<div class="space-y-3">
		<Input bind:value={draft.label} label="Name" placeholder="GitHub, Production server…" required />

		{#if mode === 'generate'}
			<div class="space-y-1.5">
				<span class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Type</span>
				<div role="radiogroup" aria-label="Key type" class="grid grid-cols-3 p-1 gap-1 rounded-lg bg-slate-100 dark:bg-slate-800">
					{#each TYPES as type (type.value)}
						<button
							type="button"
							role="radio"
							aria-checked={draft.type === type.value}
							class="py-1.5 rounded-md text-sm font-semibold transition-colors {draft.type === type.value
								? 'bg-white dark:bg-slate-900 text-violet-700 dark:text-violet-300 shadow-sm'
								: 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'}"
							onclick={() => (draft.type = type.value)}
						>
							{type.label}
						</button>
					{/each}
				</div>
				<p class="m-0 text-xs text-slate-500 dark:text-slate-400">{TYPES.find((type) => type.value === draft.type)?.hint}</p>
			</div>
			<Input bind:value={draft.comment} label="Comment (optional)" placeholder="you@example.com" />
		{:else if mode === 'import'}
			<div class="space-y-1">
				<label for="ssh-key-import" class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Private key</label>
				<textarea
					id="ssh-key-import"
					bind:value={draft.privateKey}
					rows="6"
					placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
					class="block w-full px-3 py-2 text-xs font-mono border border-slate-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500"
				></textarea>
			</div>
			<Input bind:value={draft.passphrase} type="password" label="Passphrase" placeholder="Only if the key has one" />
		{:else}
			<p class="m-0 text-xs font-mono break-all text-slate-600 dark:text-slate-300">{draft.path}</p>
			<Input bind:value={draft.passphrase} type="password" label="Passphrase" placeholder="Only if the key has one" />
		{/if}

		{#if formError}
			<p class="m-0 text-sm text-rose-600 dark:text-rose-400">{formError}</p>
		{/if}
	</div>

	{#snippet footer()}
		<div class="flex justify-end gap-2">
			<Button variant="ghost" onclick={() => (mode = null)}>Cancel</Button>
			<Button onclick={submit} loading={busy} disabled={busy || !draft.label.trim() || (mode === 'import' && !draft.privateKey.trim())}>
				{mode === 'generate' ? 'Create key' : 'Import'}
			</Button>
		</div>
	{/snippet}
</Modal>

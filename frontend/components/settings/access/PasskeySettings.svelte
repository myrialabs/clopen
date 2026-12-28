<script lang="ts">
	import { onMount } from 'svelte';
	import ws from '$frontend/utils/ws';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { createPasskey, currentRpId, passkeysSupported, suggestPasskeyName } from '$frontend/utils/passkeys';
	import Icon from '../../common/display/Icon.svelte';
	import { debug } from '$shared/utils/logger';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import AccessRow from './AccessRow.svelte';

	let open = $state(false);

	interface Passkey {
		id: string;
		name: string;
		rpId: string;
		createdAt: string;
		lastUsedAt: string | null;
	}

	let passkeys = $state<Passkey[]>([]);
	let loaded = $state(false);
	let isAdding = $state(false);
	const supported = passkeysSupported();
	const rpId = typeof window !== 'undefined' ? currentRpId() : '';

	async function load() {
		try {
			passkeys = await ws.http('auth:list-passkeys', {});
			loaded = true;
		} catch (error) {
			debug.error('settings', 'Could not load passkeys:', error);
		}
	}

	async function add() {
		isAdding = true;
		try {
			const options = await ws.http('auth:passkey-register-options', { rpId });
			const response = await createPasskey(options);
			await ws.http('auth:passkey-register', { ...response, name: suggestPasskeyName() });
			addNotification({ type: 'success', title: 'Passkey added', message: 'Use it next time you sign in' });
			await load();
		} catch (error) {
			addNotification({ type: 'error', title: 'No passkey added', message: error instanceof Error ? error.message : 'The passkey could not be added' });
		} finally {
			isAdding = false;
		}
	}

	async function remove(passkey: Passkey) {
		try {
			await ws.http('auth:delete-passkey', { id: passkey.id });
			passkeys = passkeys.filter((p) => p.id !== passkey.id);
		} catch (error) {
			addNotification({ type: 'error', title: 'Not removed', message: error instanceof Error ? error.message : 'The passkey could not be removed' });
		}
	}

	onMount(load);
</script>

<AccessRow
	title="Passkeys"
	hint="Sign in with your face, fingerprint or PIN"
	status={!loaded ? '' : passkeys.length > 0 ? `${passkeys.length} added` : supported ? 'None' : 'Not supported here'}
	onopen={supported || passkeys.length > 0 ? () => (open = true) : undefined}
/>

<Modal isOpen={open} onClose={() => (open = false)} title="Passkeys" size="sm" mobileFullscreen>
	{#if passkeys.length > 0}
		<div class="border border-slate-200 dark:border-slate-700 rounded-xl divide-y divide-slate-200 dark:divide-slate-700 mb-4 max-h-72 overflow-y-auto">
			{#each passkeys as passkey (passkey.id)}
				<div class="flex items-center gap-3 py-3 pl-4 pr-3">
					<div class="flex-1 min-w-0">
						<div class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{passkey.name}</div>
						<div class="text-xs text-slate-500 dark:text-slate-400 truncate">
							{passkey.rpId === rpId ? 'This address' : `Only on ${passkey.rpId}`} ·
							{passkey.lastUsedAt ? `last used ${new Date(passkey.lastUsedAt).toLocaleDateString()}` : 'not used yet'}
						</div>
					</div>
					<button type="button" onclick={() => remove(passkey)} title="Remove passkey" aria-label="Remove passkey"
						class="flex items-center justify-center w-8 h-8 shrink-0 rounded-lg text-slate-500 hover:text-red-600 hover:bg-red-500/10 transition-colors">
						<Icon name="lucide:trash-2" class="w-4 h-4" />
					</button>
				</div>
			{/each}
		</div>
	{:else}
		<p class="text-sm text-slate-600 dark:text-slate-400 mb-4">
			Sign in with your face, fingerprint or PIN instead of your password. A passkey works only on the address it was added on.
		</p>
	{/if}
	{#if supported}
		<button type="button" onclick={add} disabled={isAdding}
			class="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg text-sm font-semibold transition-colors disabled:opacity-50
				{passkeys.length > 0
					? 'bg-violet-500/10 border border-violet-500/20 dark:border-violet-500/25 text-violet-600 dark:text-violet-400 hover:bg-violet-500/20'
					: 'bg-violet-600 hover:bg-violet-700 text-white'}">
			<Icon name={passkeys.length > 0 ? 'lucide:plus' : 'lucide:scan-face'} class="w-4 h-4" />
			{isAdding ? 'Adding...' : 'Add passkey'}
		</button>
	{/if}
</Modal>

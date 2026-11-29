<script lang="ts">
	import { onMount } from 'svelte';
	import ws from '$frontend/utils/ws';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { createPasskey, currentRpId, passkeysSupported, suggestPasskeyName } from '$frontend/utils/passkeys';
	import Icon from '../../common/display/Icon.svelte';
	import { debug } from '$shared/utils/logger';

	interface Passkey {
		id: string;
		name: string;
		rpId: string;
		createdAt: string;
		lastUsedAt: string | null;
	}

	let passkeys = $state<Passkey[]>([]);
	let isAdding = $state(false);
	const supported = passkeysSupported();
	const rpId = typeof window !== 'undefined' ? currentRpId() : '';

	async function load() {
		try {
			passkeys = await ws.http('auth:list-passkeys', {});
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

<div class="py-1">
	<div class="flex items-start justify-between gap-3 mb-5">
		<div>
			<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1.5">Passkeys</h3>
			<p class="text-sm text-slate-600 dark:text-slate-500">
				Sign in with Face ID, Touch ID or Windows Hello.
			</p>
		</div>
		{#if supported}
			<button type="button" onclick={add} disabled={isAdding}
				class="inline-flex items-center gap-1.5 shrink-0 py-2 px-3.5 bg-violet-500/10 border border-violet-500/20 dark:border-violet-500/25 rounded-lg text-violet-600 dark:text-violet-400 text-xs font-semibold cursor-pointer transition-all duration-150 hover:bg-violet-500/20 disabled:opacity-50">
				<Icon name="lucide:scan-face" class="w-3.5 h-3.5" />
				{isAdding ? 'Adding...' : 'Add a passkey'}
			</button>
		{/if}
	</div>

	{#if passkeys.length === 0}
		<p class="text-xs text-slate-500 dark:text-slate-400">
			{supported ? 'No passkeys yet.' : 'Not supported in this browser.'}
		</p>
	{:else}
		<div class="flex flex-col gap-2">
			{#each passkeys as passkey (passkey.id)}
				<div class="flex items-center gap-3 p-3 bg-slate-100/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-800 rounded-xl">
					<Icon name="lucide:key-round" class="w-4 h-4 text-slate-500 shrink-0" />
					<div class="flex-1 min-w-0">
						<div class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{passkey.name}</div>
						<div class="text-xs text-slate-500 dark:text-slate-400 truncate">
							{passkey.rpId}{passkey.rpId === rpId ? ' (here)' : ''} ·
							{passkey.lastUsedAt ? `last used ${new Date(passkey.lastUsedAt).toLocaleDateString()}` : 'not used yet'}
						</div>
					</div>
					<button type="button" onclick={() => remove(passkey)} title="Remove passkey"
						class="flex items-center justify-center w-8 h-8 rounded-lg text-slate-500 hover:text-red-600 hover:bg-red-500/10 transition-colors">
						<Icon name="lucide:trash-2" class="w-4 h-4" />
					</button>
				</div>
			{/each}
		</div>
	{/if}
	<p class="text-xs text-slate-500 dark:text-slate-400 mt-3">
		Works only on the address it was added on.
	</p>
</div>

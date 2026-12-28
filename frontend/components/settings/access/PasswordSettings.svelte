<script lang="ts">
	/** Set or change the password. Forgotten: a sign-in code or a passkey takes the current one's place. */
	import ws from '$frontend/utils/ws';
	import { authStore } from '$frontend/stores/features/auth.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { currentRpId, passkeysSupported } from '$frontend/utils/passkeys';
	import { debug } from '$shared/utils/logger';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import AccessRow from './AccessRow.svelte';

	/** How the owner proves it is them; `recover`: nothing here can, only the server. */
	type Proof = 'password' | 'code' | 'passkey' | 'recover';

	let open = $state(false);
	let proof = $state<Proof>('password');
	/** What can stand in for the password on this device, best first. */
	let standIns = $state<('code' | 'passkey')[]>([]);
	let currentPassword = $state('');
	let code = $state('');
	let newPassword = $state('');
	let newPasswordAgain = $state('');
	let error = $state('');
	let isSaving = $state(false);

	const hasPassword = $derived(authStore.hasPassword);
	const otherStandIn = $derived(standIns.find((entry) => entry !== proof));
	const ready = $derived(!!newPassword && (!hasPassword || proof === 'passkey' || (proof === 'code' ? !!code.trim() : !!currentPassword)));

	function show() {
		proof = 'password';
		currentPassword = '';
		code = '';
		newPassword = '';
		newPasswordAgain = '';
		error = '';
		open = true;
	}

	function use(next: Proof) {
		proof = next;
		error = '';
	}

	async function forgot() {
		const found: ('code' | 'passkey')[] = [];
		try {
			const [twoFactor, passkeys] = await Promise.all([ws.http('auth:two-factor-status', {}), ws.http('auth:list-passkeys', {})]);
			if (twoFactor.enabled) found.push('code');
			if (passkeysSupported() && passkeys.some((passkey) => passkey.rpId === currentRpId())) found.push('passkey');
		} catch (err) {
			debug.error('settings', 'Could not look up other ways to confirm:', err);
			error = 'That did not work. Try again.';
			return;
		}
		standIns = found;
		use(found[0] ?? 'recover');
	}

	async function save() {
		if (!ready || isSaving) return;
		if (newPassword.length < 8) {
			error = 'Use at least 8 characters';
			return;
		}
		if (newPassword !== newPasswordAgain) {
			error = 'The two new passwords are not the same';
			return;
		}
		error = '';
		isSaving = true;
		const changing = hasPassword;
		try {
			await authStore.setPassword(
				newPassword,
				!changing ? null : proof === 'code' ? { code } : proof === 'passkey' ? { usePasskey: true } : { currentPassword }
			);
			addNotification({ type: 'success', title: changing ? 'Password changed' : 'Password set', message: 'Use it to sign in from now on' });
			open = false;
		} catch (err) {
			error = err instanceof Error ? err.message : 'The password could not be saved';
			code = '';
		} finally {
			isSaving = false;
		}
	}

	const inputClass = 'w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500';
	const linkClass = 'text-xs font-semibold text-violet-600 dark:text-violet-400 hover:underline';
</script>

<AccessRow title="Password" status={hasPassword ? '' : 'Not set'} tone="attention" onopen={show} />

<Modal isOpen={open} onClose={() => (open = false)} title={hasPassword ? 'Change password' : 'Set a password'} size="sm" mobileFullscreen>
	{#if hasPassword && proof === 'recover'}
		<div class="space-y-4 text-sm text-slate-600 dark:text-slate-400">
			<p>Run this on the computer Clopen runs on. It prints a link that lets you choose a new password:</p>
			<code class="block py-2.5 px-3 rounded-lg bg-slate-100 dark:bg-slate-950 font-mono text-slate-900 dark:text-slate-100 select-all">clopen recover</code>
			<p>Every device is signed out, and allowed addresses are turned off.</p>
			<button type="button" onclick={() => use('password')} class={linkClass}>I remember my password</button>
		</div>
	{:else}
		<form class="space-y-4" onsubmit={(e) => { e.preventDefault(); save(); }}>
			{#if hasPassword && proof === 'password'}
				<div>
					<div class="flex items-baseline justify-between gap-3 mb-1">
						<label for="current-password" class="text-sm font-medium text-slate-700 dark:text-slate-300">Current password</label>
						<button type="button" onclick={forgot} class={linkClass}>Forgot it?</button>
					</div>
					<input id="current-password" type="password" autocomplete="current-password" bind:value={currentPassword} class={inputClass} />
				</div>
			{:else if hasPassword}
				<div>
					{#if proof === 'code'}
						<label for="password-code" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Code from your app, or a backup code</label>
						<input id="password-code" type="text" autocomplete="one-time-code" spellcheck="false" maxlength={16} bind:value={code} placeholder="000000" class="{inputClass} font-mono tracking-wider" />
					{:else}
						<p class="text-sm text-slate-600 dark:text-slate-400">Your passkey will confirm it's you, with your fingerprint, face or PIN.</p>
					{/if}
					<div class="flex flex-wrap gap-x-4 gap-y-1 mt-2">
						{#if otherStandIn}
							<button type="button" onclick={() => use(otherStandIn)} class={linkClass}>{otherStandIn === 'code' ? 'Use a code instead' : 'Use a passkey instead'}</button>
						{/if}
						<button type="button" onclick={() => use('password')} class={linkClass}>I remember my password</button>
					</div>
				</div>
			{/if}
			<div>
				<label for="password-new" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">New password</label>
				<input id="password-new" type="password" autocomplete="new-password" bind:value={newPassword} class={inputClass} />
			</div>
			<div>
				<label for="password-new-again" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Type it again</label>
				<input id="password-new-again" type="password" autocomplete="new-password" bind:value={newPasswordAgain} class={inputClass} />
			</div>
			{#if error}
				<p class="text-xs text-red-500">{error}</p>
			{/if}
			<div class="flex justify-end">
				<button type="submit" disabled={isSaving || !ready}
					class="shrink-0 py-2 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
					{isSaving ? 'Saving...' : hasPassword ? 'Change password' : 'Set password'}
				</button>
			</div>
		</form>
	{/if}
</Modal>

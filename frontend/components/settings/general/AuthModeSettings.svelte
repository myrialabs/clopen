<script lang="ts">
	import { systemSettings } from '$frontend/stores/features/settings.svelte';
	import { authStore } from '$frontend/stores/features/auth.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import OptionCards from '../common/OptionCards.svelte';
	import Dialog from '../../common/overlay/Dialog.svelte';
	import type { AuthMode } from '$shared/types/stores/settings';

	const currentMode = $derived(systemSettings.authMode);

	// Off → on: a password first (when none exists yet). On → off: a confirmation.
	let showTurnOn = $state(false);
	let showTurnOff = $state(false);
	let password = $state('');
	let passwordAgain = $state('');
	let dialogError = $state('');
	let isSwitching = $state(false);

	const needsPassword = $derived(!authStore.hasPassword);

	function requestModeChange(mode: AuthMode) {
		if (mode === currentMode) return;
		dialogError = '';
		if (mode === 'required') {
			password = '';
			passwordAgain = '';
			showTurnOn = true;
		} else {
			showTurnOff = true;
		}
	}

	async function turnOn() {
		if (needsPassword) {
			if (password.length < 8) {
				dialogError = 'Use at least 8 characters';
				return;
			}
			if (password !== passwordAgain) {
				dialogError = 'The two passwords are not the same';
				return;
			}
		}
		isSwitching = true;
		try {
			await authStore.turnOnSignIn(needsPassword ? password : undefined);
			showTurnOn = false;
			addNotification({ type: 'success', title: 'Sign-in is on', message: 'Other devices now sign in with your password' });
		} catch (error) {
			dialogError = error instanceof Error ? error.message : 'Sign-in could not be turned on';
		} finally {
			isSwitching = false;
		}
	}

	async function turnOff() {
		isSwitching = true;
		try {
			await authStore.turnOffSignIn();
			showTurnOff = false;
		} catch (error) {
			showTurnOff = false;
			addNotification({ type: 'error', title: 'Sign-in is still on', message: error instanceof Error ? error.message : 'Sign-in could not be turned off' });
		} finally {
			isSwitching = false;
		}
	}
</script>

<OptionCards
	value={currentMode}
	options={[
		{
			id: 'none',
			label: 'No Login',
			icon: 'lucide:lock-open',
			detail: authStore.local || currentMode === 'none' ? 'This computer only' : 'Only possible on the computer Clopen runs on',
			disabled: isSwitching || (!authStore.local && currentMode !== 'none')
		},
		{ id: 'required', label: 'With Login', icon: 'lucide:lock', detail: 'Any device, with your password', disabled: isSwitching }
	]}
	onChange={(id) => requestModeChange(id as AuthMode)}
/>

<!-- No Login: confirm -->
<Dialog
	bind:isOpen={showTurnOff}
	onClose={() => { showTurnOff = false; }}
	type="info"
	title="Turn sign-in off?"
	message="Only this computer will be able to open Clopen."
	confirmText="Turn off"
	cancelText="Cancel"
	showCancel={true}
	onConfirm={turnOff}
/>

<!-- With Login: a password first -->
<Dialog
	bind:isOpen={showTurnOn}
	onClose={() => { showTurnOn = false; }}
	type="info"
	title="Turn sign-in on"
	closable={!isSwitching}
	closeOnConfirm={false}
	confirmText={isSwitching ? 'Turning on...' : 'Turn on'}
	cancelText="Cancel"
	showCancel={true}
	onConfirm={turnOn}
>
	{#snippet children()}
		<div class="space-y-3">
			<h3 class="text-lg font-semibold text-slate-900 dark:text-slate-100">Turn sign-in on</h3>
			<p class="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
				Other devices will need to sign in again.
			</p>
			{#if needsPassword}
				<div class="space-y-2.5">
					<div>
						<label for="mode-password" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Choose a password</label>
						<input id="mode-password" type="password" autocomplete="new-password" bind:value={password}
							class="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" />
					</div>
					<div>
						<label for="mode-password-again" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Type it again</label>
						<input id="mode-password-again" type="password" autocomplete="new-password" bind:value={passwordAgain}
							class="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" />
					</div>
				</div>
			{/if}
			{#if dialogError}
				<p class="text-sm text-red-500">{dialogError}</p>
			{/if}
		</div>
	{/snippet}
</Dialog>

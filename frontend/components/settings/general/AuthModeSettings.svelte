<script lang="ts">
	import { systemSettings } from '$frontend/stores/features/settings.svelte';
	import { authStore } from '$frontend/stores/features/auth.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import Icon from '../../common/display/Icon.svelte';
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

<div class="py-1">
<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1.5">Sign-in</h3>
<p class="text-sm text-slate-600 dark:text-slate-500 mb-5">Who can open Clopen</p>

<div class="flex flex-col gap-3.5">
	<!-- No Login -->
	<button
		type="button"
		disabled={isSwitching || (!authStore.local && currentMode !== 'none')}
		class="w-full text-left p-4 bg-slate-100/80 dark:bg-slate-800/80 border rounded-xl transition-all
			{currentMode === 'none'
				? 'border-violet-500/50 ring-1 ring-violet-500/20'
				: 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'}
			disabled:opacity-50 disabled:cursor-not-allowed"
		onclick={() => requestModeChange('none')}
	>
		<div class="flex items-center gap-3.5">
			<div class="flex items-center justify-center w-10 h-10 rounded-lg shrink-0
				{currentMode === 'none'
					? 'bg-violet-500/15 text-violet-600 dark:text-violet-400'
					: 'bg-slate-200/80 dark:bg-slate-700 text-slate-400'}">
				<Icon name="lucide:lock-open" class="w-5 h-5" />
			</div>
			<div class="flex-1 min-w-0">
				<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">No Login</div>
				<div class="text-xs text-slate-600 dark:text-slate-500">
					{#if authStore.local || currentMode === 'none'}
						No password. This computer only.
					{:else}
						Only on the computer Clopen runs on.
					{/if}
				</div>
			</div>
			{#if currentMode === 'none'}
				<div class="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300 shrink-0">
					<span class="w-1.5 h-1.5 rounded-full bg-violet-500"></span>
					Active
				</div>
			{/if}
		</div>
	</button>

	<!-- With Login -->
	<button
		type="button"
		disabled={isSwitching}
		class="w-full text-left p-4 bg-slate-100/80 dark:bg-slate-800/80 border rounded-xl transition-all
			{currentMode === 'required'
				? 'border-violet-500/50 ring-1 ring-violet-500/20'
				: 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'}
			disabled:opacity-50 disabled:cursor-not-allowed"
		onclick={() => requestModeChange('required')}
	>
		<div class="flex items-center gap-3.5">
			<div class="flex items-center justify-center w-10 h-10 rounded-lg shrink-0
				{currentMode === 'required'
					? 'bg-violet-500/15 text-violet-600 dark:text-violet-400'
					: 'bg-slate-200/80 dark:bg-slate-700 text-slate-400'}">
				<Icon name="lucide:lock" class="w-5 h-5" />
			</div>
			<div class="flex-1 min-w-0">
				<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">With Login</div>
				<div class="text-xs text-slate-600 dark:text-slate-500">
					Password required. Use it from any device.
				</div>
			</div>
			{#if currentMode === 'required'}
				<div class="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300 shrink-0">
					<span class="w-1.5 h-1.5 rounded-full bg-violet-500"></span>
					Active
				</div>
			{/if}
		</div>
	</button>
</div>
</div>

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

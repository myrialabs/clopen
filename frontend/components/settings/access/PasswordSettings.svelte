<script lang="ts">
	import { authStore } from '$frontend/stores/features/auth.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';

	let currentPassword = $state('');
	let newPassword = $state('');
	let newPasswordAgain = $state('');
	let error = $state('');
	let isSaving = $state(false);

	const hasPassword = $derived(authStore.hasPassword);

	async function save() {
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
		try {
			await authStore.setPassword(newPassword, hasPassword ? currentPassword : undefined);
			currentPassword = '';
			newPassword = '';
			newPasswordAgain = '';
			addNotification({ type: 'success', title: hasPassword ? 'Password changed' : 'Password set', message: 'Use it to sign in from now on' });
		} catch (err) {
			error = err instanceof Error ? err.message : 'The password could not be saved';
		} finally {
			isSaving = false;
		}
	}

	const inputClass = 'w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500';
</script>

<div class="py-1">
	<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1.5">Password</h3>
	<p class="text-sm text-slate-600 dark:text-slate-500 mb-5">
		{hasPassword ? 'Change your password.' : 'Set a password to sign in with.'}
	</p>

	<form class="p-4 bg-slate-100/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-800 rounded-xl space-y-3" onsubmit={(e) => { e.preventDefault(); save(); }}>
		{#if hasPassword}
			<div>
				<label for="current-password" class="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Current password</label>
				<input id="current-password" type="password" autocomplete="current-password" bind:value={currentPassword} class={inputClass} />
			</div>
		{/if}
		<div class="grid sm:grid-cols-2 gap-3">
			<div>
				<label for="password-new" class="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">New password</label>
				<input id="password-new" type="password" autocomplete="new-password" bind:value={newPassword} class={inputClass} />
			</div>
			<div>
				<label for="password-new-again" class="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Type it again</label>
				<input id="password-new-again" type="password" autocomplete="new-password" bind:value={newPasswordAgain} class={inputClass} />
			</div>
		</div>
		{#if error}
			<p class="text-xs text-red-500">{error}</p>
		{/if}
		<div class="flex items-center justify-between gap-3">
			<p class="text-xs text-slate-500 dark:text-slate-400">
				Forgot it? Run <code class="font-mono font-semibold text-[0.92em] text-slate-800 dark:text-slate-100 bg-slate-200 dark:bg-slate-700 border border-slate-300 dark:border-slate-600 px-1.5 py-0.5 rounded">clopen recover</code> on the server.
			</p>
			<button type="submit" disabled={isSaving || !newPassword}
				class="shrink-0 py-2 px-3.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-xs font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
				{isSaving ? 'Saving...' : hasPassword ? 'Change password' : 'Set password'}
			</button>
		</div>
	</form>
</div>

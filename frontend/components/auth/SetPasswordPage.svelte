<script lang="ts">
	import { authStore } from '$frontend/stores/features/auth.svelte';

	// Shown after a recovery link signed this browser in: every device was
	// signed out, and the way back in for all of them is a new password.
	let password = $state('');
	let passwordAgain = $state('');
	let error = $state('');
	let isSaving = $state(false);

	async function save() {
		if (password.length < 8) {
			error = 'Use at least 8 characters';
			return;
		}
		if (password !== passwordAgain) {
			error = 'The two passwords are not the same';
			return;
		}
		error = '';
		isSaving = true;
		try {
			await authStore.setPassword(password);
			await authStore.finishRecovery();
		} catch (err) {
			error = err instanceof Error ? err.message : 'The password could not be saved';
		} finally {
			isSaving = false;
		}
	}
</script>

<div class="fixed inset-0 z-[9999] p-safe bg-white dark:bg-slate-950 flex items-center justify-center overflow-y-auto">
	<form class="flex flex-col items-center gap-6 text-center px-4 py-8 max-w-md w-full" onsubmit={(e) => { e.preventDefault(); save(); }}>
		<img src="/favicon.svg" alt="Clopen" class="w-16 h-16 rounded-2xl shadow-xl" />

		<div class="space-y-1">
			<h1 class="text-2xl font-bold text-slate-900 dark:text-slate-100">Choose a new password</h1>
			<p class="text-sm text-slate-500 dark:text-slate-400">
				Other devices were signed out.
			</p>
		</div>

		<div class="w-full space-y-3 text-left">
			<div>
				<label for="new-password" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">New password</label>
				<input id="new-password" type="password" autocomplete="new-password" bind:value={password}
					class="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" />
			</div>
			<div>
				<label for="new-password-again" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Type it again</label>
				<input id="new-password-again" type="password" autocomplete="new-password" bind:value={passwordAgain}
					class="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500" />
			</div>
		</div>

		{#if error}
			<p class="text-sm text-red-500">{error}</p>
		{/if}

		<button type="submit" disabled={isSaving || !password}
			class="w-full py-2 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
			{isSaving ? 'Saving...' : 'Save and continue'}
		</button>
	</form>
</div>

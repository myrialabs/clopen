<script lang="ts">
	import { authStore } from '$frontend/stores/features/auth.svelte';
	import { passkeysSupported } from '$frontend/utils/passkeys';
	import Icon from '$frontend/components/common/display/Icon.svelte';

	// People sign in with the password (or a passkey). Only an install from
	// before passwords, which has none yet, signs in with its old access token
	// — until a password is chosen in Settings.
	const method = $derived<'password' | 'token'>(authStore.hasPassword ? 'password' : 'token');
	let secret = $state('');
	let error = $state('');
	let isLoading = $state(false);

	// Sign-in off, and this is another device: there is nothing to sign in to.
	const localOnly = $derived(authStore.authMode === 'none' && !authStore.local);
	const canUsePasskey = $derived(authStore.hasPasskeys && passkeysSupported());

	// Rate limit countdown
	let lockoutSeconds = $state(0);
	let countdownInterval: ReturnType<typeof setInterval> | null = null;

	function parseRateLimitSeconds(message: string): number {
		const match = message.match(/Try again in (\d+) seconds/);
		return match ? parseInt(match[1], 10) : 0;
	}

	function startCountdown(seconds: number) {
		stopCountdown();
		lockoutSeconds = seconds;
		countdownInterval = setInterval(() => {
			lockoutSeconds -= 1;
			if (lockoutSeconds <= 0) {
				stopCountdown();
				error = '';
			}
		}, 1000);
	}

	function stopCountdown() {
		lockoutSeconds = 0;
		if (countdownInterval) {
			clearInterval(countdownInterval);
			countdownInterval = null;
		}
	}

	const isLockedOut = $derived(lockoutSeconds > 0);

	// Build display error — replace server seconds with live countdown
	const displayError = $derived(
		isLockedOut
			? `Too many failed attempts. Try again in ${lockoutSeconds} seconds.`
			: error
	);

	async function attempt(run: () => Promise<void>) {
		error = '';
		isLoading = true;
		try {
			await run();
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Sign-in failed';
			error = message;
			const seconds = parseRateLimitSeconds(message);
			if (seconds > 0) startCountdown(seconds);
		} finally {
			isLoading = false;
		}
	}

	function handleLogin() {
		const value = method === 'token' ? secret.trim() : secret;
		if (!value) {
			error = method === 'token' ? 'Enter your access token' : 'Enter your password';
			return;
		}
		if (method === 'token' && !value.startsWith('clp_pat_')) {
			error = 'An access token starts with clp_pat_';
			return;
		}
		void attempt(() => (method === 'token' ? authStore.login(value) : authStore.loginWithPassword(value)));
	}

</script>

<div class="fixed inset-0 z-[9999] bg-white dark:bg-slate-950 flex items-center justify-center overflow-y-auto">
	<div class="flex flex-col items-center gap-6 text-center px-4 py-8 max-w-md w-full">
		<div>
			<img src="/favicon.svg" alt="Clopen" class="w-16 h-16 rounded-2xl shadow-xl" />
		</div>

		{#if localOnly}
			<div class="space-y-3">
				<h1 class="text-2xl font-bold text-slate-900 dark:text-slate-100">Clopen</h1>
				<p class="text-sm text-slate-600 dark:text-slate-400">
					This Clopen only opens on the computer it runs on.
				</p>
				<p class="text-sm text-slate-600 dark:text-slate-400">
					To use it from here, turn on <span class="font-medium text-slate-800 dark:text-slate-200">With Login</span> on that computer.
				</p>
			</div>
		{:else}
			<div class="space-y-1">
				<h1 class="text-2xl font-bold text-slate-900 dark:text-slate-100">Clopen</h1>
				<p class="text-sm text-slate-500 dark:text-slate-400">
					{method === 'password' ? 'Enter your password to sign in' : 'Sign in with your access token'}
				</p>
			</div>

			<form class="w-full space-y-4" onsubmit={(e) => { e.preventDefault(); if (!isLockedOut) handleLogin(); }}>
				{#if canUsePasskey && method === 'password'}
					<button
						type="button"
						onclick={() => attempt(() => authStore.loginWithPasskey())}
						disabled={isLoading || isLockedOut}
						class="w-full inline-flex items-center justify-center gap-2 py-2 px-4 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-900 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
					>
						<Icon name="lucide:scan-face" class="w-4 h-4" />
						Sign in with a passkey
					</button>
					<div class="flex items-center gap-3 text-xs text-slate-400">
						<div class="flex-1 h-px bg-slate-200 dark:bg-slate-800"></div>
						or
						<div class="flex-1 h-px bg-slate-200 dark:bg-slate-800"></div>
					</div>
				{/if}

				<div class="text-left">
					<label for="secret" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
						{method === 'password' ? 'Password' : 'Access token'}
					</label>
					<input
						id="secret"
						type="password"
						autocomplete={method === 'password' ? 'current-password' : 'off'}
						bind:value={secret}
						placeholder={method === 'token' ? 'clp_pat_...' : ''}
						disabled={isLoading || isLockedOut}
						class="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500 disabled:opacity-50 {method === 'token' ? 'font-mono' : ''}"
					/>
				</div>

				{#if displayError}
					<p class="text-sm text-red-500">{displayError}</p>
				{/if}

				<button
					type="submit"
					disabled={isLoading || !secret || isLockedOut}
					class="w-full py-2 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
				>
					{isLoading ? 'Signing in...' : 'Sign In'}
				</button>
			</form>

			<div class="space-y-2 text-xs text-slate-500 dark:text-slate-400">
				<p>Can't sign in? Run <code class="font-mono font-semibold text-[0.92em] text-slate-800 dark:text-slate-100 bg-slate-200 dark:bg-slate-700 border border-slate-300 dark:border-slate-600 px-1.5 py-0.5 rounded">clopen recover</code> on the server.</p>
			</div>
		{/if}
	</div>
</div>

<script lang="ts">
	import { onMount } from 'svelte';
	import { authStore } from '$frontend/stores/features/auth.svelte';
	import { themeStore, toggleDarkMode, initializeTheme } from '$frontend/stores/ui/theme.svelte';
	import { settings, updateSettings, applyFontSize } from '$frontend/stores/features/settings.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import StackSettings from '$frontend/components/settings/stack/StackSettings.svelte';
	import AIEnginesSettings from '$frontend/components/settings/engines/AIEnginesSettings.svelte';
	import type { AuthMode } from '$shared/types/stores/settings';
	import type { IconName } from '$shared/types/ui/icons';

	// Ensure theme is initialized (normally done in WorkspaceLayout which hasn't mounted yet)
	onMount(() => {
		initializeTheme();
	});

	// ─── Wizard state ───
	type WizardStep = 'auth-mode' | 'stack' | 'engines' | 'preferences';
	const ALL_STEPS: WizardStep[] = ['auth-mode', 'stack', 'engines', 'preferences'];

	let currentStep = $state<WizardStep>('auth-mode');
	let completedSteps = $state<Set<WizardStep>>(new Set());
	// No Login only exists on the computer Clopen runs on; anywhere else the
	// choice is With Login from the start.
	let selectedAuthMode = $state<AuthMode>(authStore.local ? 'none' : 'required');

	// Whether the owner already exists (data exists, just re-onboarding)
	let isExistingUser = $state(false);

	$effect(() => {
		if (authStore.currentUser && !isExistingUser) {
			isExistingUser = true;
		}
	});

	// Sync auth mode from server only for existing users (re-onboarding).
	$effect(() => {
		if (isExistingUser && authStore.authMode) {
			selectedAuthMode = authStore.authMode;
		}
	});

	const visibleSteps = $derived(ALL_STEPS);

	function goToNextStep() {
		completedSteps.add(currentStep);
		completedSteps = new Set(completedSteps);

		const idx = ALL_STEPS.indexOf(currentStep);
		if (idx < ALL_STEPS.length - 1) {
			currentStep = ALL_STEPS[idx + 1];
		}
	}

	function goToPrevStep() {
		const idx = ALL_STEPS.indexOf(currentStep);
		if (idx > 0) {
			const destIdx = idx - 1;
			// Clear destination and all forward steps from completed
			for (let i = destIdx; i < ALL_STEPS.length; i++) {
				completedSteps.delete(ALL_STEPS[i]);
			}
			completedSteps = new Set(completedSteps);
			currentStep = ALL_STEPS[destIdx];
		}
	}

	let finishError = $state('');
	let finishLoading = $state(false);

	async function finishWizard() {
		finishError = '';
		finishLoading = true;
		try {
			// Nothing to prime here: whatever the wizard configured is already the
			// current config, and the backend brings engines up against it on its own.
			// Only leaves the wizard once the server confirms setup is recorded;
			// otherwise the next refresh would land right back here.
			await authStore.completeSetup();
		} catch (err) {
			finishError = err instanceof Error ? err.message : 'Setup could not be saved';
		} finally {
			finishLoading = false;
		}
	}

	// ─── Step Labels ───
	const stepLabels: Record<WizardStep, { label: string; icon: IconName }> = {
		'auth-mode': { label: 'Sign-in', icon: 'lucide:shield' },
		'stack': { label: 'Stack', icon: 'lucide:hammer' },
		'engines': { label: 'Engines', icon: 'lucide:plug' },
		'preferences': { label: 'Preferences', icon: 'lucide:palette' }
	};

	// ─── Step 1: Sign-in ───
	let authModeLoading = $state(false);
	let authModeError = $state('');
	let password = $state('');
	let passwordAgain = $state('');
	// Opened from the server log's link (`#setup/CODE`) the code is already here.
	let setupCode = $state(window.location.hash.startsWith('#setup/') ? decodeURIComponent(window.location.hash.slice(7)) : '');

	// A password is asked for when sign-in is chosen and none exists yet.
	const needsPassword = $derived(selectedAuthMode === 'required' && (!isExistingUser || !authStore.hasPassword));

	function passwordError(): string {
		if (!needsPassword) return '';
		if (password.length < 8) return 'Use at least 8 characters for your password';
		if (password !== passwordAgain) return 'The two passwords are not the same';
		return '';
	}

	async function confirmAuthMode() {
		authModeError = passwordError();
		if (!authModeError && !isExistingUser && authStore.setupCodeRequired && !setupCode.trim()) {
			authModeError = 'Enter the setup code from Clopen\'s server log';
		}
		if (authModeError) return;
		authModeLoading = true;

		try {
			if (!isExistingUser) {
				// Fresh setup — create the owner in the chosen mode
				if (selectedAuthMode === 'none') await authStore.setupNoAuth();
				else await authStore.setup(password, setupCode.trim() || undefined);
				if (window.location.hash.startsWith('#setup/')) history.replaceState(null, '', window.location.pathname);
			} else if (selectedAuthMode !== authStore.authMode) {
				// Returning (wizard shown again after refresh) — apply the selected mode
				if (selectedAuthMode === 'none') await authStore.turnOffSignIn();
				else await authStore.turnOnSignIn(needsPassword ? password : undefined);
			}
			password = '';
			passwordAgain = '';
			goToNextStep();
		} catch (err) {
			authModeError = err instanceof Error ? err.message : 'Setup failed';
		} finally {
			authModeLoading = false;
		}
	}

	// ─── Step 4: Preferences ───
	const FONT_SIZE_MIN = 8;
	const FONT_SIZE_MAX = 24;

	function handleFontSizeChange(e: Event) {
		const value = Number((e.target as HTMLInputElement).value);
		applyFontSize(value);
		updateSettings({ fontSize: value });
	}

	function fontSizePercent() {
		return ((settings.fontSize - FONT_SIZE_MIN) / (FONT_SIZE_MAX - FONT_SIZE_MIN)) * 100;
	}
</script>

<div class="fixed inset-0 z-9999 p-safe bg-white dark:bg-slate-950 overflow-y-auto">
	<div class="min-h-full grid place-items-center px-4 py-8">
	<div class="flex flex-col items-center gap-6 text-center max-w-xl w-full">
		<!-- Logo -->
		<div>
			<img src="/favicon.svg" alt="Clopen" class="w-14 h-14 rounded-2xl shadow-xl" />
		</div>

		<div class="space-y-1">
			<h1 class="text-2xl font-bold text-slate-900 dark:text-slate-100">Welcome to Clopen</h1>
			<p class="text-sm text-slate-500 dark:text-slate-400">Let's set things up in a few quick steps.<br>All of these can be changed later in Settings.</p>
		</div>

		<!-- Stepper -->
		<div class="flex items-center w-full max-w-sm">
			{#each visibleSteps as step, i (step)}
				{@const isActive = step === currentStep}
				{@const currentIdx = visibleSteps.indexOf(currentStep)}
				{@const isPast = i < currentIdx}
				{@const isCompleted = completedSteps.has(step) && isPast}
				{@const info = stepLabels[step]}

				{#if i > 0}
					<div class="flex-1 h-0.5 mx-1 rounded-full {i <= currentIdx ? 'bg-violet-400 dark:bg-violet-500' : 'bg-slate-200 dark:bg-slate-700'}"></div>
				{/if}

				<button
					type="button"
					class="flex items-center justify-center w-8 h-8 rounded-full transition-colors shrink-0
						{isActive
							? 'bg-violet-600 text-white shadow-sm shadow-violet-500/30'
							: isCompleted
								? 'bg-violet-600 text-white'
								: 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500'}"
					disabled={!isPast}
					onclick={() => { if (isPast) currentStep = step; }}
					title={info.label}
				>
					{#if isCompleted}
						<Icon name="lucide:check" class="w-4 h-4" />
					{:else}
						<span class="text-xs font-bold">{i + 1}</span>
					{/if}
				</button>
			{/each}
		</div>

		<!-- Step Content -->
		<div class="w-full">
			<!-- ════════ Step 1: Sign-in ════════ -->
			{#if currentStep === 'auth-mode'}
				<div class="space-y-4">
					<div class="text-center">
						<h2 class="text-base font-semibold text-slate-900 dark:text-slate-100 mb-1">Sign-in</h2>
						<p class="text-sm text-slate-500 dark:text-slate-400">
							Who can open Clopen.
						</p>
					</div>

					{#if !isExistingUser && authStore.setupCodeRequired}
						<div class="text-left p-4 rounded-xl border border-violet-200 dark:border-violet-800/60 bg-violet-50/60 dark:bg-violet-950/20">
							<label for="setup-code" class="block text-sm font-semibold text-slate-900 dark:text-slate-100 mb-1">Setup code</label>
							<p class="text-xs text-slate-600 dark:text-slate-400 mb-2.5">
								Shown in the server log (terminal or <code class="font-mono font-semibold text-[0.92em] text-slate-800 dark:text-slate-100 bg-slate-200 dark:bg-slate-700 border border-slate-300 dark:border-slate-600 px-1.5 py-0.5 rounded">docker logs</code>).
							</p>
							<input
								id="setup-code"
								type="text"
								autocomplete="off"
								spellcheck="false"
								bind:value={setupCode}
								placeholder="ABCD-EFGH"
								class="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-sm font-mono tracking-widest uppercase focus:outline-none focus:ring-2 focus:ring-violet-500"
							/>
						</div>
					{/if}

					<div class="grid gap-3">
						<!-- No Login -->
						<button
							type="button"
							disabled={!authStore.local}
							class="w-full text-left p-4 rounded-xl border-2 transition-all disabled:opacity-60 disabled:cursor-not-allowed
								{selectedAuthMode === 'none'
									? 'border-violet-500 bg-violet-50/50 dark:bg-violet-900/10'
									: 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'}"
							onclick={() => { selectedAuthMode = 'none'; }}
						>
							<div class="flex items-start gap-3">
								<div class="flex items-center justify-center w-10 h-10 rounded-lg shrink-0
									{selectedAuthMode === 'none'
										? 'bg-violet-100 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400'
										: 'bg-slate-100 dark:bg-slate-800 text-slate-400'}">
									<Icon name="lucide:lock-open" class="w-5 h-5" />
								</div>
								<div class="flex-1 min-w-0">
									<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">No Login</div>
									<div class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
										{#if authStore.local}
											No password. This computer only.
										{:else}
											Only on the computer Clopen runs on.
										{/if}
									</div>
								</div>
								{#if selectedAuthMode === 'none'}
									<Icon name="lucide:circle-check" class="w-5 h-5 shrink-0 text-violet-500 ml-auto mt-0.5" />
								{/if}
							</div>
						</button>

						<!-- With Login -->
						<button
							type="button"
							class="w-full text-left p-4 rounded-xl border-2 transition-all
								{selectedAuthMode === 'required'
									? 'border-violet-500 bg-violet-50/50 dark:bg-violet-900/10'
									: 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'}"
							onclick={() => { selectedAuthMode = 'required'; }}
						>
							<div class="flex items-start gap-3">
								<div class="flex items-center justify-center w-10 h-10 rounded-lg shrink-0
									{selectedAuthMode === 'required'
										? 'bg-violet-100 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400'
										: 'bg-slate-100 dark:bg-slate-800 text-slate-400'}">
									<Icon name="lucide:lock" class="w-5 h-5" />
								</div>
								<div class="flex-1 min-w-0">
									<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">With Login</div>
									<div class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
										Password required. Use it from any device.
									</div>
								</div>
								{#if selectedAuthMode === 'required'}
									<Icon name="lucide:circle-check" class="w-5 h-5 shrink-0 text-violet-500 ml-auto mt-0.5" />
								{/if}
							</div>
						</button>
					</div>

					{#if needsPassword}
						<div class="text-left space-y-2.5">
							<div>
								<label for="setup-password" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Choose a password</label>
								<input
									id="setup-password"
									type="password"
									autocomplete="new-password"
									bind:value={password}
									class="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500"
								/>
							</div>
							<div>
								<label for="setup-password-again" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Type it again</label>
								<input
									id="setup-password-again"
									type="password"
									autocomplete="new-password"
									bind:value={passwordAgain}
									onkeydown={(e) => { if (e.key === 'Enter') confirmAuthMode(); }}
									class="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500"
								/>
							</div>
							<p class="text-xs text-slate-500 dark:text-slate-400">
								At least 8 characters.
							</p>
						</div>
					{/if}

					{#if authModeError}
						<p class="text-sm text-red-500">{authModeError}</p>
					{/if}

					<button
						onclick={confirmAuthMode}
						disabled={authModeLoading}
						class="w-full py-2.5 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
					>
						{#if authModeLoading}
							<span class="inline-flex items-center gap-2">
								<Icon name="lucide:loader" class="w-4 h-4 animate-spin" />
								Setting up...
							</span>
						{:else}
							Continue
						{/if}
					</button>
				</div>

			<!-- ════════ Step 2: Stack ════════ -->
			{:else if currentStep === 'stack'}
				<div class="space-y-4">
					<div class="text-center">
						<h2 class="text-base font-semibold text-slate-900 dark:text-slate-100 mb-1">Stack</h2>
						<p class="text-sm text-slate-500 dark:text-slate-400">
							Install binaries clopen depends on, directly on the server.
						</p>
					</div>

					<div class="text-left">
						<StackSettings showHeader={false} />
					</div>

					<div class="flex gap-2 sticky bottom-0 z-10 pt-3 pb-3 bg-white dark:bg-slate-950 border-t border-slate-200/70 dark:border-slate-800/70">
						<button
							onclick={goToPrevStep}
							class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
						>
							Back
						</button>
						<button
							onclick={goToNextStep}
							class="flex-1 py-2.5 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-medium transition-colors"
						>
							Continue
						</button>
					</div>
				</div>

			<!-- ════════ Step 4: AI Engines ════════ -->
			{:else if currentStep === 'engines'}
				<div class="space-y-4 text-left">
					<div class="text-center">
						<h2 class="text-base font-semibold text-slate-900 dark:text-slate-100 mb-1">Engines</h2>
						<p class="text-sm text-slate-500 dark:text-slate-400">
							Connect accounts and configure providers for your AI engines.
						</p>
					</div>

					<AIEnginesSettings showHeader={false} compact onOpenStack={goToPrevStep} />

					<div class="flex gap-2 sticky bottom-0 z-10 pt-3 pb-3 bg-white dark:bg-slate-950 border-t border-slate-200/70 dark:border-slate-800/70">
						<button
							onclick={goToPrevStep}
							class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
						>
							Back
						</button>
						<button
							onclick={goToNextStep}
							class="flex-1 py-2.5 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-medium transition-colors"
						>
							Continue
						</button>
					</div>
				</div>

			<!-- ════════ Step 5: Preferences ════════ -->
			{:else if currentStep === 'preferences'}
				<div class="space-y-4">
					<div class="text-center">
						<h2 class="text-base font-semibold text-slate-900 dark:text-slate-100 mb-1">Preferences</h2>
						<p class="text-sm text-slate-500 dark:text-slate-400">
							Customize your experience.
						</p>
					</div>

					<!-- Theme -->
					<div class="text-left p-4 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50">
						<div class="flex items-center justify-between">
							<div class="flex items-center gap-3">
								<div class="flex items-center justify-center w-9 h-9 rounded-lg bg-violet-500/10 text-violet-600 dark:text-violet-400">
									<Icon name={themeStore.isDark ? 'lucide:moon' : 'lucide:sun'} class="w-4.5 h-4.5" />
								</div>
								<div>
									<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">Dark Mode</div>
									<div class="text-xs text-slate-500 dark:text-slate-400">
										Currently: <span class="font-medium">{themeStore.isDark ? 'Dark' : 'Light'}</span>
									</div>
								</div>
							</div>
							<label class="relative inline-block w-12 h-6.5 shrink-0">
								<input
									type="checkbox"
									checked={themeStore.isDark}
									onchange={toggleDarkMode}
									class="opacity-0 w-0 h-0"
								/>
								<span
									class="absolute cursor-pointer inset-0 bg-slate-600/40 rounded-3xl transition-all duration-200
									before:absolute before:content-[''] before:h-5 before:w-5 before:left-0.75 before:bottom-0.75 before:bg-white before:rounded-full before:transition-all before:duration-200
									{themeStore.isDark
										? 'bg-gradient-to-br from-violet-600 to-purple-600 before:translate-x-5.5'
										: ''}"
								></span>
							</label>
						</div>
					</div>

					<!-- Sound Notifications -->
					<div class="text-left p-4 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50">
						<div class="flex items-center justify-between">
							<div class="flex items-center gap-3">
								<div class="flex items-center justify-center w-9 h-9 rounded-lg bg-violet-500/10 text-violet-600 dark:text-violet-400">
									<Icon name="lucide:volume-2" class="w-4.5 h-4.5" />
								</div>
								<div>
									<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">Sound Notifications</div>
									<div class="text-xs text-slate-500 dark:text-slate-400">Play sound when response completes</div>
								</div>
							</div>
							<label class="relative inline-block w-12 h-6.5 shrink-0">
								<input
									type="checkbox"
									checked={settings.soundNotifications}
									onchange={() => updateSettings({ soundNotifications: !settings.soundNotifications })}
									class="opacity-0 w-0 h-0"
								/>
								<span
									class="absolute cursor-pointer inset-0 bg-slate-600/40 rounded-3xl transition-all duration-200
									before:absolute before:content-[''] before:h-5 before:w-5 before:left-0.75 before:bottom-0.75 before:bg-white before:rounded-full before:transition-all before:duration-200
									{settings.soundNotifications
										? 'bg-gradient-to-br from-violet-600 to-purple-600 before:translate-x-5.5'
										: ''}"
								></span>
							</label>
						</div>
					</div>

					<!-- Font Size -->
					<div class="text-left p-4 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50">
						<div class="flex items-center gap-3 mb-3">
							<div class="flex items-center justify-center w-9 h-9 rounded-lg bg-violet-500/10 text-violet-600 dark:text-violet-400">
								<Icon name="lucide:type" class="w-4.5 h-4.5" />
							</div>
							<div class="flex-1">
								<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">Font Size</div>
								<div class="text-xs text-slate-500 dark:text-slate-400">Adjust the base font size</div>
							</div>
							<div class="text-sm font-semibold text-violet-600 dark:text-violet-400">
								{settings.fontSize}px
							</div>
						</div>
						<div class="flex items-center gap-2.5 px-0.5">
							<span class="text-xs text-slate-500 shrink-0">A</span>
							<div class="relative flex-1 h-1.5">
								<div class="absolute inset-0 bg-slate-300 dark:bg-slate-700 rounded-full"></div>
								<div
									class="absolute inset-y-0 left-0 bg-gradient-to-r from-violet-500 to-purple-500 rounded-full"
									style="width: {fontSizePercent()}%"
								></div>
								<input
									type="range"
									min={FONT_SIZE_MIN}
									max={FONT_SIZE_MAX}
									step="1"
									value={settings.fontSize}
									oninput={handleFontSizeChange}
									class="absolute inset-0 w-full opacity-0 cursor-pointer h-full"
								/>
								<div
									class="absolute top-1/2 -translate-y-1/2 w-4 h-4 bg-white border-2 border-violet-500 rounded-full shadow-sm pointer-events-none"
									style="left: calc({fontSizePercent()}% - {fontSizePercent() / 100 * 16}px)"
								></div>
							</div>
							<span class="text-base text-slate-500 shrink-0">A</span>
						</div>
					</div>

					<!-- Message Layout -->
					<div class="text-left p-4 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50">
						<div class="flex items-center gap-3 mb-3">
							<div class="flex items-center justify-center w-9 h-9 rounded-lg bg-violet-500/10 text-violet-600 dark:text-violet-400">
								<Icon name="lucide:layout-list" class="w-4.5 h-4.5" />
							</div>
							<div>
								<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">Message Layout</div>
								<div class="text-xs text-slate-500 dark:text-slate-400">Choose how AI chat messages are displayed</div>
							</div>
						</div>
						<div class="grid grid-cols-2 gap-2">
							<button
								type="button"
								onclick={() => updateSettings({ chatAppearance: 'classic' })}
								aria-pressed={settings.chatAppearance === 'classic'}
								class="flex flex-col gap-1.5 p-2.5 rounded-lg border-2 transition-all text-left {settings.chatAppearance === 'classic'
									? 'border-violet-500 bg-violet-500/5'
									: 'border-slate-200 dark:border-slate-700 hover:border-violet-500/40'}"
							>
								<div class="flex flex-col gap-0.5 rounded bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 overflow-hidden h-10">
									<div class="border border-slate-200 dark:border-slate-700 rounded mx-1 mt-1 overflow-hidden">
										<div class="flex items-center gap-1 px-1 py-0.5 bg-slate-100 dark:bg-slate-800">
											<div class="w-3 h-0.5 rounded-full bg-slate-300 dark:bg-slate-600"></div>
											<div class="flex-1"></div>
											<div class="w-2 h-0.5 rounded-full bg-slate-300 dark:bg-slate-600"></div>
										</div>
										<div class="px-1 py-0.5">
											<div class="w-full h-0.5 rounded-full bg-slate-200 dark:bg-slate-700"></div>
										</div>
									</div>
									<div class="border border-slate-200 dark:border-slate-700 rounded mx-1 overflow-hidden">
										<div class="flex items-center gap-1 px-1 py-0.5 bg-slate-100 dark:bg-slate-800">
											<div class="w-2 h-0.5 rounded-full bg-slate-300 dark:bg-slate-600"></div>
											<div class="flex-1"></div>
											<div class="w-2 h-0.5 rounded-full bg-slate-300 dark:bg-slate-600"></div>
										</div>
										<div class="px-1 py-0.5">
											<div class="w-3/4 h-0.5 rounded-full bg-slate-200 dark:bg-slate-700"></div>
										</div>
									</div>
								</div>
								<div class="flex items-center justify-between">
									<span class="text-xs font-semibold text-slate-900 dark:text-slate-100">Classic</span>
									{#if settings.chatAppearance === 'classic'}
										<Icon name="lucide:circle-check" class="w-3.5 h-3.5 text-violet-500" />
									{/if}
								</div>
								<span class="text-2xs text-slate-500 dark:text-slate-400">Cards with headers and content sections</span>
							</button>
							<button
								type="button"
								onclick={() => updateSettings({ chatAppearance: 'compact' })}
								aria-pressed={settings.chatAppearance === 'compact'}
								class="flex flex-col gap-1.5 p-2.5 rounded-lg border-2 transition-all text-left {settings.chatAppearance === 'compact'
									? 'border-violet-500 bg-violet-500/5'
									: 'border-slate-200 dark:border-slate-700 hover:border-violet-500/40'}"
							>
								<div class="relative flex flex-col gap-[3px] rounded bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-1.5 h-10 overflow-hidden">
									<!-- Bold summary header -->
									<div class="w-4/5 h-0.5 rounded-full bg-slate-300 dark:bg-slate-600"></div>
									<!-- Timeline body: vertical rail runs behind the icon nodes -->
									<div class="relative flex flex-col gap-[3px]">
										<div class="absolute top-[2px] bottom-[2px] left-[1px] w-[2px] rounded-full bg-slate-300 dark:bg-slate-600"></div>
										<!-- Edited row -->
										<div class="relative flex items-center gap-1">
											<span class="relative z-10 w-1 h-1 rounded-[1px] bg-slate-400 dark:bg-slate-500 shrink-0"></span>
											<div class="w-2/5 h-0.5 rounded-full bg-slate-200 dark:bg-slate-700"></div>
										</div>
										<!-- Wrote row -->
										<div class="relative flex items-center gap-1">
											<span class="relative z-10 w-1 h-1 rounded-[1px] bg-slate-400 dark:bg-slate-500 shrink-0"></span>
											<div class="w-1/5 h-0.5 rounded-full bg-slate-200 dark:bg-slate-700"></div>
										</div>
										<!-- Read row -->
										<div class="relative flex items-center gap-1">
											<span class="relative z-10 w-1 h-1 rounded-[1px] bg-slate-400 dark:bg-slate-500 shrink-0"></span>
											<div class="w-1/2 h-0.5 rounded-full bg-slate-200 dark:bg-slate-700"></div>
										</div>
									</div>
								</div>
								<div class="flex items-center justify-between">
									<span class="text-xs font-semibold text-slate-900 dark:text-slate-100">Compact</span>
									{#if settings.chatAppearance === 'compact'}
										<Icon name="lucide:circle-check" class="w-3.5 h-3.5 text-violet-500" />
									{/if}
								</div>
								<span class="text-2xs text-slate-500 dark:text-slate-400">Dense rows linked by a timeline rail</span>
							</button>
						</div>
					</div>

					{#if finishError}
						<p class="text-sm text-red-500 text-left">{finishError}</p>
					{/if}

					<div class="flex gap-2 sticky bottom-0 z-10 pt-3 pb-3 bg-white dark:bg-slate-950 border-t border-slate-200/70 dark:border-slate-800/70">
						<button
							onclick={goToPrevStep}
							class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 text-sm font-medium hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
						>
							Back
						</button>
						<button
							onclick={finishWizard}
							disabled={finishLoading}
							class="flex-1 py-2.5 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
						>
							{finishLoading ? 'Saving...' : 'Finish Setup'}
						</button>
					</div>
				</div>
			{/if}
		</div>
	</div>
	</div>
</div>

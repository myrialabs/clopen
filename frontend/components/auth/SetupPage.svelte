<!--
  The setup wizard: who can open Clopen, which AI it works with, and how it
  looks. Three short steps; everything else has a sensible start and a place in
  Settings. The last two show the same cards as Settings, so nothing here has to
  be learned twice.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import ws from '$frontend/utils/ws';
	import { authStore } from '$frontend/stores/features/auth.svelte';
	import { settings, updateSettings } from '$frontend/stores/features/settings.svelte';
	import { initializeTheme } from '$frontend/stores/ui/theme.svelte';
	import Button from '$frontend/components/common/display/Button.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Switch from '$frontend/components/common/form/Switch.svelte';
	import AppearanceSettings from '$frontend/components/settings/appearance/AppearanceSettings.svelte';
	import AIEnginesSettings from '$frontend/components/settings/engines/AIEnginesSettings.svelte';
	import ToolInstallCard from '$frontend/components/settings/stack/ToolInstallCard.svelte';
	import type { AuthMode } from '$shared/types/stores/settings';
	import type { IconName } from '$shared/types/ui/icons';

	// Normally done in WorkspaceLayout, which has not mounted yet.
	onMount(() => {
		initializeTheme();
	});

	// ─── Steps ───
	const STEPS = [
		{ id: 'access', label: 'Access', title: 'Where will you use Clopen?', hint: '' },
		{ id: 'ai', label: 'AI', title: 'Choose your AI agents', hint: 'OpenCode is free and works without an account. Add others now or later.' },
		{ id: 'preferences', label: 'Preferences', title: 'Make it yours', hint: '' }
	] as const;

	let stepIndex = $state(0);
	const step = $derived(STEPS[stepIndex]);
	let page = $state<HTMLDivElement>();

	function goTo(index: number) {
		stepIndex = index;
		// The next step starts at its top, however far this one was scrolled.
		page?.scrollTo({ top: 0 });
	}

	// ─── 1. Access ───
	// Going without a password only exists on the computer Clopen runs on;
	// anywhere else the choice is a password from the start.
	let selectedAuthMode = $state<AuthMode>(authStore.local ? 'none' : 'required');
	let accessLoading = $state(false);
	let accessError = $state('');
	let password = $state('');
	let passwordAgain = $state('');
	// Opened from the server log's link (`#setup/CODE`) the code is already here.
	let setupCode = $state(window.location.hash.startsWith('#setup/') ? decodeURIComponent(window.location.hash.slice(7)) : '');

	// The owner exists already: the wizard is shown again after a refresh.
	const isExistingUser = $derived(!!authStore.currentUser);

	$effect(() => {
		if (isExistingUser && authStore.authMode) selectedAuthMode = authStore.authMode;
	});

	const ACCESS: { mode: AuthMode; icon: IconName; title: string; hint: string }[] = [
		{
			mode: 'none',
			icon: 'lucide:laptop',
			title: 'Just this computer',
			hint: authStore.local ? 'Opens right away, without a password.' : 'Only offered on the computer Clopen runs on.'
		},
		{ mode: 'required', icon: 'lucide:smartphone', title: 'My other devices too', hint: 'Use it from your phone as well, with a password.' }
	];

	// A password is asked for when one is wanted and none exists yet.
	const needsPassword = $derived(selectedAuthMode === 'required' && (!isExistingUser || !authStore.hasPassword));
	const needsSetupCode = $derived(!isExistingUser && authStore.setupCodeRequired);

	function accessProblem(): string {
		if (needsPassword && password.length < 8) return 'Use at least 8 characters for your password';
		if (needsPassword && password !== passwordAgain) return 'The two passwords are not the same';
		if (needsSetupCode && !setupCode.trim()) return "Enter the setup code from Clopen's server log";
		return '';
	}

	async function confirmAccess() {
		if (accessLoading) return;
		accessError = accessProblem();
		if (accessError) return;
		accessLoading = true;

		try {
			if (!isExistingUser) {
				// Fresh setup: create the owner in the chosen mode.
				if (selectedAuthMode === 'none') await authStore.setupNoAuth();
				else await authStore.setup(password, setupCode.trim() || undefined);
				if (window.location.hash.startsWith('#setup/')) history.replaceState(null, '', window.location.pathname);
			} else if (selectedAuthMode !== authStore.authMode) {
				if (selectedAuthMode === 'none') await authStore.turnOffSignIn();
				else await authStore.turnOnSignIn(needsPassword ? password : undefined);
			}
			password = '';
			passwordAgain = '';
			goTo(1);
		} catch (err) {
			accessError = err instanceof Error ? err.message : 'Setup failed';
		} finally {
			accessLoading = false;
		}
	}

	// ─── 2. AI ───
	// Agents are installed in their own cards. Of the other tools only a missing
	// one is worth a word here; the full list is in Settings.
	const TOOLS = [
		{ id: 'git', title: 'Git', description: 'Keeps the history of your projects.' },
		{ id: 'chrome', title: 'Chrome', description: 'Shows your website in the Preview panel.' }
	] as const;
	let missingTools = $state<(typeof TOOLS)[number]['id'][]>([]);

	async function findMissingTools() {
		const found = await Promise.all(
			TOOLS.map(async ({ id }) => {
				try {
					return (await ws.http('stack:status', { tool: id })).status.installed ? null : id;
				} catch {
					return null;
				}
			})
		);
		missingTools = found.filter((id) => id !== null);
	}

	// Asked only once the owner exists: before that the server answers nobody.
	$effect(() => {
		if (step.id === 'ai') void findMissingTools();
	});

	// ─── 3. Preferences ───
	let finishError = $state('');
	let finishLoading = $state(false);

	async function finish() {
		finishError = '';
		finishLoading = true;
		try {
			// Only leaves the wizard once the server confirms setup is recorded;
			// otherwise the next refresh would land right back here.
			await authStore.completeSetup();
		} catch (err) {
			finishError = err instanceof Error ? err.message : 'Setup could not be saved';
		} finally {
			finishLoading = false;
		}
	}
</script>

{#snippet footer(label: string, onclick: () => void, loading = false)}
	<div class="flex gap-2 sticky bottom-0 z-10 py-3 bg-white dark:bg-slate-950 border-t border-slate-200/70 dark:border-slate-800/70">
		<Button variant="outline" onclick={() => goTo(stepIndex - 1)}>Back</Button>
		<Button class="flex-1" {onclick} {loading}>{label}</Button>
	</div>
{/snippet}

<div bind:this={page} class="fixed inset-0 z-9999 p-safe bg-white dark:bg-slate-950 overflow-y-auto">
	<!-- From the top, not centred: nothing jumps when a step or the password fields appear. -->
	<div class="flex justify-center px-4 pt-8 md:pt-16 {step.id === 'access' ? 'pb-8' : ''}">
		<div class="flex flex-col items-center gap-6 max-w-xl w-full min-w-0">
			<div class="flex flex-col items-center gap-4 text-center">
				<img src="/favicon.svg" alt="" class="w-14 h-14 rounded-2xl shadow-xl" />
				<div class="space-y-1">
					<h1 class="m-0 text-2xl font-bold text-slate-900 dark:text-slate-100">Welcome to Clopen</h1>
					<p class="m-0 text-sm text-slate-500 dark:text-slate-400">Three quick steps. You can change all of it later in Settings.</p>
				</div>
			</div>

			<ol class="flex w-full max-w-sm m-0 p-0 list-none" aria-label="Setup steps">
				{#each STEPS as entry, i (entry.id)}
					{@const isPast = i < stepIndex}
					<li class="relative flex-1 flex justify-center" aria-current={i === stepIndex ? 'step' : undefined}>
						{#if i > 0}
							<span class="absolute top-4 right-[calc(50%+1.25rem)] w-[calc(100%-2.5rem)] h-0.5 -translate-y-1/2 rounded-full {i <= stepIndex ? 'bg-violet-500' : 'bg-slate-200 dark:bg-slate-700'}" aria-hidden="true"></span>
						{/if}
						<button
							type="button"
							class="relative flex flex-col items-center gap-1.5 p-0 bg-transparent border-none {isPast ? 'cursor-pointer' : ''}"
							disabled={!isPast || accessLoading || finishLoading}
							onclick={() => goTo(i)}
						>
							<span
								class="flex items-center justify-center w-8 h-8 rounded-full text-xs font-bold transition-colors
									{i <= stepIndex ? 'bg-violet-600 text-white' : 'bg-slate-200 dark:bg-slate-700 text-slate-500 dark:text-slate-400'}"
							>
								{#if isPast}<Icon name="lucide:check" class="w-4 h-4" />{:else}{i + 1}{/if}
							</span>
							<span class="text-xs {i === stepIndex ? 'font-semibold text-slate-900 dark:text-slate-100' : 'text-slate-500 dark:text-slate-400'}">{entry.label}</span>
						</button>
					</li>
				{/each}
			</ol>

			<div class="w-full space-y-4">
				<div class="text-center">
					<h2 class="m-0 text-base font-semibold text-slate-900 dark:text-slate-100">{step.title}</h2>
					{#if step.hint}<p class="mt-1 mb-0 text-sm text-slate-500 dark:text-slate-400">{step.hint}</p>{/if}
				</div>

				{#if step.id === 'access'}
					<form
						class="space-y-4"
						onsubmit={(event) => {
							event.preventDefault();
							void confirmAccess();
						}}
					>
						{#if needsSetupCode}
							<div class="p-4 rounded-xl border border-violet-200 dark:border-violet-800/60 bg-violet-50/60 dark:bg-violet-950/20">
								<label for="setup-code" class="block text-sm font-semibold text-slate-900 dark:text-slate-100 mb-1">Setup code</label>
								<p class="m-0 mb-2.5 text-xs text-slate-600 dark:text-slate-400">
									Shown in the server log (terminal or <code class="font-mono font-semibold text-slate-800 dark:text-slate-100">docker logs</code>).
								</p>
								<input
									id="setup-code"
									type="text"
									autocomplete="off"
									spellcheck="false"
									bind:value={setupCode}
									placeholder="ABCD-EFGH"
									class="field font-mono tracking-widest uppercase"
								/>
							</div>
						{/if}

						<div class="grid gap-3" role="radiogroup" aria-label="Where will you use Clopen?">
							{#each ACCESS as choice (choice.mode)}
								{@const selected = selectedAuthMode === choice.mode}
								<button
									type="button"
									role="radio"
									aria-checked={selected}
									disabled={choice.mode === 'none' && !authStore.local}
									class="flex items-center gap-3 w-full p-4 rounded-xl border-2 text-left cursor-pointer transition-colors disabled:opacity-60 disabled:cursor-not-allowed
										{selected
										? 'border-violet-500 bg-violet-50/50 dark:bg-violet-900/10'
										: 'bg-transparent border-slate-200 dark:border-slate-700 enabled:hover:border-violet-500/40'}"
									onclick={() => (selectedAuthMode = choice.mode)}
								>
									<span
										class="flex items-center justify-center w-10 h-10 rounded-lg shrink-0
											{selected ? 'bg-violet-500/10 dark:bg-violet-500/15 text-violet-600 dark:text-violet-400' : 'bg-slate-100 dark:bg-slate-800 text-slate-400'}"
									>
										<Icon name={choice.icon} class="w-5 h-5" />
									</span>
									<span class="flex-1 min-w-0">
										<span class="block text-sm font-semibold text-slate-900 dark:text-slate-100">{choice.title}</span>
										<span class="block mt-0.5 text-xs text-slate-500 dark:text-slate-400">{choice.hint}</span>
									</span>
									{#if selected}<Icon name="lucide:circle-check" class="w-5 h-5 shrink-0 text-violet-500" />{/if}
								</button>
							{/each}
						</div>

						{#if needsPassword}
							<div class="space-y-2.5">
								<div>
									<label for="setup-password" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Choose a password</label>
									<input id="setup-password" type="password" autocomplete="new-password" bind:value={password} placeholder="At least 8 characters" class="field" />
								</div>
								<div>
									<label for="setup-password-again" class="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Type it again</label>
									<input id="setup-password-again" type="password" autocomplete="new-password" bind:value={passwordAgain} class="field" />
								</div>
							</div>
						{/if}

						{#if accessError}<p class="m-0 text-sm text-red-500" role="alert">{accessError}</p>{/if}

						<Button type="submit" class="w-full" loading={accessLoading}>{accessLoading ? 'Setting up…' : 'Continue'}</Button>
					</form>
				{:else if step.id === 'ai'}
					<AIEnginesSettings />

					{#if missingTools.length > 0}
						<section class="space-y-2">
							<h3 class="m-0 text-sm font-semibold text-slate-900 dark:text-slate-100">Also missing on {authStore.local ? 'this computer' : 'the server'}</h3>
							{#each TOOLS.filter((tool) => missingTools.includes(tool.id)) as tool (tool.id)}
								<ToolInstallCard tool={tool.id} title={tool.title} description={tool.description} />
							{/each}
						</section>
					{/if}

					{@render footer('Continue', () => goTo(2))}
				{:else}
					<AppearanceSettings showHeader={false} />

					<div class="flex items-center gap-3.5 p-4 bg-slate-100/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-800 rounded-xl">
						<div class="flex items-center justify-center w-10 h-10 shrink-0 bg-violet-500/10 dark:bg-violet-500/15 rounded-lg text-violet-600 dark:text-violet-400">
							<Icon name="lucide:volume-2" class="w-5 h-5" />
						</div>
						<div class="flex-1 min-w-0">
							<div class="text-sm font-semibold text-slate-900 dark:text-slate-100">Sound</div>
							<div class="mt-0.5 text-xs text-slate-600 dark:text-slate-500">Play a sound when a reply is ready</div>
						</div>
						<Switch checked={settings.soundNotifications} onchange={() => updateSettings({ soundNotifications: !settings.soundNotifications })} label="Sound" />
					</div>

					{#if finishError}<p class="m-0 text-sm text-red-500" role="alert">{finishError}</p>{/if}
					{@render footer(finishLoading ? 'Opening…' : 'Open Clopen', finish, finishLoading)}
				{/if}
			</div>
		</div>
	</div>
</div>

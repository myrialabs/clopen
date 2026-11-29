<script lang="ts">
	/**
	 * Settings → Sign-in & Devices, in tabs rather than one long scroll:
	 *   Sign-in              — No Login or With Login.
	 *   Password & passkeys  — how the owner signs in (sign-in on only).
	 *   Devices              — the browsers signed in, and signing this one out.
	 *   API token            — for scripts and tools, not for signing in (sign-in on only).
	 */
	import { systemSettings } from '$frontend/stores/features/settings.svelte';
	import { authStore } from '$frontend/stores/features/auth.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import AuthModeSettings from '../general/AuthModeSettings.svelte';
	import AccessTokenSettings from './AccessTokenSettings.svelte';
	import PasswordSettings from './PasswordSettings.svelte';
	import PasskeySettings from './PasskeySettings.svelte';
	import SignedInDevicesSettings from './SignedInDevicesSettings.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	type Tab = 'sign-in' | 'password' | 'devices' | 'token';

	let tab = $state<Tab>('sign-in');

	const isNoAuth = $derived(systemSettings.authMode === 'none');

	const tabs = $derived(
		([
			{ id: 'sign-in', label: 'Sign-in', icon: 'lucide:shield', signInOnly: false },
			{ id: 'password', label: 'Password & passkeys', icon: 'lucide:key-round', signInOnly: true },
			{ id: 'devices', label: 'Devices', icon: 'lucide:smartphone', signInOnly: false },
			{ id: 'token', label: 'API token', icon: 'lucide:terminal', signInOnly: true }
		] as { id: Tab; label: string; icon: IconName; signInOnly: boolean }[]).filter((entry) => !entry.signInOnly || !isNoAuth)
	);

	// Turning sign-in off hides two tabs; never leave one of them showing.
	$effect(() => {
		if (!tabs.some((entry) => entry.id === tab)) tab = 'sign-in';
	});
</script>

<div class="space-y-4">
	<div class="flex gap-1 border-b border-slate-200 dark:border-slate-800 overflow-x-auto" role="tablist">
		{#each tabs as entry (entry.id)}
			<button
				type="button"
				role="tab"
				aria-selected={tab === entry.id}
				class="relative flex items-center gap-1.5 px-3 py-2 text-sm font-medium whitespace-nowrap bg-transparent border-none cursor-pointer transition-colors
					{tab === entry.id ? 'text-violet-600 dark:text-violet-400' : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'}"
				onclick={() => (tab = entry.id)}
			>
				<Icon name={entry.icon} class="w-4 h-4" />
				{entry.label}
				{#if tab === entry.id}
					<span class="absolute bottom-0 inset-x-0 h-0.5 rounded-full bg-violet-600 dark:bg-violet-400"></span>
				{/if}
			</button>
		{/each}
	</div>

	{#if tab === 'sign-in'}
		<AuthModeSettings />
	{:else if tab === 'password'}
		<PasswordSettings />
		<div class="mt-6">
			<PasskeySettings />
		</div>
	{:else if tab === 'devices'}
		<SignedInDevicesSettings />
		<div class="mt-6">
			<button
				type="button"
				onclick={() => authStore.logout()}
				class="inline-flex items-center gap-1.5 py-2.5 px-4 bg-red-500/10 border border-red-500/20 rounded-lg text-red-600 dark:text-red-400 text-sm font-semibold cursor-pointer transition-all duration-150 hover:bg-red-500/20 hover:border-red-600/40"
			>
				<Icon name="lucide:log-out" class="w-4 h-4" />
				Sign out of this device
			</button>
		</div>
	{:else}
		<AccessTokenSettings />
	{/if}
</div>

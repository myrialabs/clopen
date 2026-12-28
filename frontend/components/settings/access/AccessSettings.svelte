<script lang="ts">
	/**
	 * Settings → Sign-in & Devices, split by what people come for:
	 *   Sign-in — how you get in. No Login or With Login; with login, one row
	 *             each for the password, passkeys, two-step sign-in and allowed
	 *             addresses. A row opens a dialog, so the page stays this short.
	 *   Devices — who is in: signed-in browsers and recent sign-ins.
	 */
	import { systemSettings } from '$frontend/stores/features/settings.svelte';
	import { authStore } from '$frontend/stores/features/auth.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import AuthModeSettings from '../general/AuthModeSettings.svelte';
	import PasswordSettings from './PasswordSettings.svelte';
	import PasskeySettings from './PasskeySettings.svelte';
	import TwoFactorSettings from './TwoFactorSettings.svelte';
	import AllowedAddressesSettings from './AllowedAddressesSettings.svelte';
	import SignedInDevicesSettings from './SignedInDevicesSettings.svelte';
	import SignInHistory from './SignInHistory.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	type Tab = 'sign-in' | 'devices';

	const tabs: { id: Tab; label: string; icon: IconName }[] = [
		{ id: 'sign-in', label: 'Sign-in', icon: 'lucide:shield' },
		{ id: 'devices', label: 'Devices', icon: 'lucide:smartphone' }
	];

	let tab = $state<Tab>('sign-in');
	const isNoAuth = $derived(systemSettings.authMode === 'none');

	const list = 'border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-200 dark:divide-slate-800 overflow-hidden';
</script>

{#snippet section(title: string)}
	<h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100 pt-2 mb-2">{title}</h3>
{/snippet}

<div class="space-y-4">
	<div class="flex gap-1 border-b border-slate-200 dark:border-slate-800" role="tablist">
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
		{@render section('Who can open Clopen')}
		<AuthModeSettings />
		{#if !isNoAuth}
			{@render section('Signing in')}
			<div class={list}>
				<PasswordSettings />
				<PasskeySettings />
			</div>
			{@render section('Extra protection')}
			<div class={list}>
				<TwoFactorSettings />
				<AllowedAddressesSettings />
			</div>
		{/if}
	{:else}
		<SignedInDevicesSettings />
		<SignInHistory />
		<button
			type="button"
			onclick={() => authStore.logout()}
			class="inline-flex items-center gap-1.5 py-2 px-3.5 bg-red-500/10 border border-red-500/20 rounded-lg text-red-600 dark:text-red-400 text-xs font-semibold cursor-pointer transition-colors hover:bg-red-500/20"
		>
			<Icon name="lucide:log-out" class="w-3.5 h-3.5" />
			Sign out of this device
		</button>
	{/if}
</div>

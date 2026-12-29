<!--
  Settings → Agents: the accounts each engine works with, and everything Clopen
  installs on this machine. A missing engine is installed right where its accounts
  would be; Install lists them all, with Git, Chrome and the preview pack.
-->
<script lang="ts">
	import Tabs from '$frontend/components/common/display/Tabs.svelte';
	import { settingsModalState, type EnginesTab } from '$frontend/stores/ui/settings-modal.svelte';
	import StackSettings from '../stack/StackSettings.svelte';
	import AIEnginesSettings from './AIEnginesSettings.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	const TABS: { id: EnginesTab; label: string; icon: IconName }[] = [
		{ id: 'accounts', label: 'Accounts', icon: 'lucide:user-round-cog' },
		{ id: 'install', label: 'Install', icon: 'lucide:download' }
	];
</script>

<div class="flex flex-col gap-4 py-1">
	<h3 class="m-0 text-base font-bold text-slate-900 dark:text-slate-100">Agents</h3>

	<Tabs tabs={TABS} active={settingsModalState.enginesTab} onChange={(id) => (settingsModalState.enginesTab = id)} label="Agent settings" />

	{#if settingsModalState.enginesTab === 'accounts'}
		<AIEnginesSettings />
	{:else}
		<StackSettings />
	{/if}
</div>

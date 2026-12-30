<script lang="ts">
	/**
	 * Settings → Git, in parts rather than one long scroll:
	 *   Services   — GitHub, GitLab, Gitea, Bitbucket sign-ins. They publish,
	 *                push over HTTPS and bring issues and pull requests in.
	 *   Identities — the name and email commits carry, and an SSH key or token
	 *                for servers no service account covers.
	 *   SSH Keys   — the keys themselves, also used by the SSH Client.
	 *   Messages   — how generated commit messages and branch names read.
	 */
	import Tabs from '$frontend/components/common/display/Tabs.svelte';
	import GitServicesTab from './GitServicesTab.svelte';
	import GitIdentitiesSettings from './GitIdentitiesSettings.svelte';
	import GitMessagesTab from './GitMessagesTab.svelte';
	import SshKeysSettings from '../ssh-keys/SshKeysSettings.svelte';
	import { settingsModalState, type GitTab } from '$frontend/stores/ui/settings-modal.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	const TABS: { id: GitTab; label: string; icon: IconName }[] = [
		{ id: 'services', label: 'Services', icon: 'lucide:cloud' },
		{ id: 'identities', label: 'Identities', icon: 'lucide:user-round-pen' },
		{ id: 'ssh-keys', label: 'SSH Keys', icon: 'lucide:key-round' },
		{ id: 'messages', label: 'Messages', icon: 'lucide:message-square-text' }
	];
</script>

<div class="flex flex-col gap-4 py-1">
	<h3 class="m-0 text-base font-bold text-slate-900 dark:text-slate-100">Git</h3>

	<Tabs tabs={TABS} active={settingsModalState.gitTab} onChange={(id) => (settingsModalState.gitTab = id)} label="Git settings" />

	{#if settingsModalState.gitTab === 'services'}
		<GitServicesTab />
	{:else if settingsModalState.gitTab === 'identities'}
		<GitIdentitiesSettings />
	{:else if settingsModalState.gitTab === 'ssh-keys'}
		<SshKeysSettings />
	{:else}
		<GitMessagesTab />
	{/if}
</div>

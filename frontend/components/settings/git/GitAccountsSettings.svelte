<script lang="ts">
	/**
	 * Settings → Git Accounts.
	 *
	 * One page for "who am I to git", in two tabs rather than one long scroll:
	 *   Services   — GitHub, GitLab, Gitea, Bitbucket sign-ins. They publish,
	 *                push over HTTPS and bring issues and pull requests in.
	 *   Identities — the name and email commits carry, and an SSH key or token
	 *                for servers no service account covers.
	 * They used to be two Settings sections whose names said the same thing.
	 */
	import Tabs from '$frontend/components/common/display/Tabs.svelte';
	import GitServicesTab from './GitServicesTab.svelte';
	import GitIdentitiesSettings from './GitIdentitiesSettings.svelte';
	import { settingsModalState } from '$frontend/stores/ui/settings-modal.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	type Tab = 'services' | 'identities';

	let tab = $state<Tab>('services');

	// A deep link (the identity picker's "Manage…") can ask for the second tab.
	$effect(() => {
		const wanted = settingsModalState.gitAccountsTab;
		if (!wanted) return;
		tab = wanted;
		settingsModalState.gitAccountsTab = null;
	});

	const TABS: { id: Tab; label: string; icon: IconName }[] = [
		{ id: 'services', label: 'Services', icon: 'lucide:cloud' },
		{ id: 'identities', label: 'Commit identities', icon: 'lucide:user-round-pen' }
	];
</script>

<div class="space-y-4">
	<div>
		<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 m-0">Git Accounts</h3>
	</div>

	<Tabs tabs={TABS} active={tab} onChange={(id) => (tab = id)} />

	{#if tab === 'services'}
		<GitServicesTab />
	{:else}
		<GitIdentitiesSettings showHeader={false} />
	{/if}
</div>

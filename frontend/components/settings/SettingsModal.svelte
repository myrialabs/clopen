<!-- Settings: how Clopen behaves. What the user builds and reuses is in the Library. -->
<script lang="ts">
	import type { Component } from 'svelte';
	import SectionModal from '$frontend/components/common/overlay/SectionModal.svelte';
	import { librarySections, openLibrary } from '$frontend/stores/ui/library-modal.svelte';
	import {
		settingsModalState,
		closeSettingsModal,
		setActiveSection,
		settingsSections,
		settingsGroups,
		type SettingsSection
	} from '$frontend/stores/ui/settings-modal.svelte';
	import ModelsSettings from './model/ModelsSettings.svelte';
	import EnginesSettings from './engines/EnginesSettings.svelte';
	import UsageSettings from './usage/UsageSettings.svelte';
	import MemorySettings from './memory/MemorySettings.svelte';
	import PermissionsSettings from './permissions/PermissionsSettings.svelte';
	import GitSettings from './git/GitSettings.svelte';
	import ChatAppsSettings from './chat-apps/ChatAppsSettings.svelte';
	import TunnelSettings from './tunnel/TunnelSettings.svelte';
	import FileSharesSettings from './files/FileSharesSettings.svelte';
	import AppearanceSettings from './appearance/AppearanceSettings.svelte';
	import NotificationSettings from './notifications/NotificationSettings.svelte';
	import AccessSettings from './access/AccessSettings.svelte';
	import FilesFoldersSettings from './files/FilesFoldersSettings.svelte';
	import AboutDeviceSettings, { prefetchDeviceInfo, prefetchProjectsOverview } from './system/AboutDeviceSettings.svelte';
	import StorageSettings from './storage/StorageSettings.svelte';
	import MobileDevSettings from './stack/mobile-dev/MobileDevSettings.svelte';
	import SystemSettings from './system/SystemSettings.svelte';
	import SupportSettings from './support/SupportSettings.svelte';
	import ScopedSection from './project/ScopedSection.svelte';
	import ProjectPermissionsPanel from './project/ProjectPermissionsPanel.svelte';

	/** Every section but Permissions, which also has a part for the open project. */
	const PAGES: Record<Exclude<SettingsSection, 'permissions'>, Component> = {
		models: ModelsSettings,
		engines: EnginesSettings,
		usage: UsageSettings,
		memory: MemorySettings,
		git: GitSettings,
		'chat-apps': ChatAppsSettings,
		tunnel: TunnelSettings,
		'file-shares': FileSharesSettings,
		appearance: AppearanceSettings,
		notifications: NotificationSettings,
		access: AccessSettings,
		files: FilesFoldersSettings,
		'mobile-dev': MobileDevSettings,
		machine: AboutDeviceSettings,
		storage: StorageSettings,
		system: SystemSettings,
		support: SupportSettings
	};

	const groups = settingsGroups.map((group) => ({ ...group, sections: settingsSections.filter((section) => section.group === group.id) }));

	// Prefetch Machine data the moment the modal opens so the slow
	// system:device-info probes and the projects:overview snapshot already run
	// in background while the user browses other sections. Machine then shows
	// cached data instantly instead of a long skeleton.
	$effect(() => {
		if (settingsModalState.isOpen) {
			prefetchDeviceInfo();
			prefetchProjectsOverview();
		}
	});
</script>

<SectionModal
	isOpen={settingsModalState.isOpen}
	onClose={closeSettingsModal}
	title="Settings"
	{groups}
	active={settingsModalState.activeSection}
	onSelect={setActiveSection}
	elsewhere={{ label: 'In the Library', sections: librarySections, onSelect: openLibrary }}
>
	{#snippet children(section)}
		{#if section === 'permissions'}
			<ScopedSection title="Permissions" description="Allow or deny tools per agent.">
				{#snippet global()}<PermissionsSettings showHeader={false} />{/snippet}
				{#snippet project(projectId)}<ProjectPermissionsPanel {projectId} />{/snippet}
			</ScopedSection>
		{:else}
			{@const Page = PAGES[section]}
			<Page />
		{/if}
	{/snippet}
</SectionModal>

<!-- The Library: what the user builds and reuses with any engine. -->
<script lang="ts">
	import SectionModal from '$frontend/components/common/overlay/SectionModal.svelte';
	import ScopedSection from '$frontend/components/settings/project/ScopedSection.svelte';
	import ProjectInstructionsPanel from '$frontend/components/settings/project/ProjectInstructionsPanel.svelte';
	import ProjectMcpPanel from '$frontend/components/settings/project/ProjectMcpPanel.svelte';
	import SkillsSettings from '$frontend/components/settings/skills/SkillsSettings.svelte';
	import SubagentsSettings from '$frontend/components/settings/subagents/SubagentsSettings.svelte';
	import InstructionsSettings from '$frontend/components/settings/instructions/InstructionsSettings.svelte';
	import IntegrationsSettings from '$frontend/components/settings/integrations/IntegrationsSettings.svelte';
	import PermissionsSettings from '$frontend/components/settings/permissions/PermissionsSettings.svelte';
	import ProjectPermissionsPanel from '$frontend/components/settings/project/ProjectPermissionsPanel.svelte';
	import ProfilesSettings from '$frontend/components/settings/profiles/ProfilesSettings.svelte';
	import { closeLibrary, libraryModalState, librarySections, setLibrarySection } from '$frontend/stores/ui/library-modal.svelte';
</script>

<SectionModal
	isOpen={libraryModalState.isOpen}
	onClose={closeLibrary}
	title="Library"
	icon="lucide:library"
	bind:menuOpen={libraryModalState.menuOpen}
	groups={[{ id: 'library', sections: librarySections }]}
	active={libraryModalState.activeSection}
	onSelect={setLibrarySection}
>
	{#snippet children(section)}
		{#if section === 'skills'}
			<!-- One list: skills on this machine and the open repository's together. -->
			<SkillsSettings />
		{:else if section === 'subagents'}
			<!-- One list: installed subagents and the open repository's together. -->
			<SubagentsSettings />
		{:else if section === 'instructions'}
			<ScopedSection title="Instructions" description="Standing instructions for every agent.">
				{#snippet global()}<InstructionsSettings />{/snippet}
				{#snippet project(projectId)}<ProjectInstructionsPanel {projectId} />{/snippet}
			</ScopedSection>
		{:else if section === 'integrations'}
			<ScopedSection title="Integrations" description="Connected services and MCP servers.">
				{#snippet global()}<IntegrationsSettings />{/snippet}
				{#snippet project(projectId)}<ProjectMcpPanel {projectId} />{/snippet}
			</ScopedSection>
		{:else if section === 'permissions'}
			<ScopedSection title="Permissions" description="Allow or deny tools per agent.">
				{#snippet global()}<PermissionsSettings showHeader={false} />{/snippet}
				{#snippet project(projectId)}<ProjectPermissionsPanel {projectId} />{/snippet}
			</ScopedSection>
		{:else}
			<ProfilesSettings />
		{/if}
	{/snippet}
</SectionModal>

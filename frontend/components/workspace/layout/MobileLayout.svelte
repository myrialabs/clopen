<script lang="ts">
	import { workspaceState } from '$frontend/stores/ui/workspace.svelte';
	import PanelContainer from '../PanelContainer.svelte';
	import MobileNavigator from '../MobileNavigator.svelte';
	import MobileTabBar from '../MobileTabBar.svelte';

	const activePanelId = $derived(workspaceState.activeMobilePanel);
</script>

<div class="flex flex-col h-full w-full">
	<MobileNavigator />

	<main id="main-content" class="flex-1 min-h-0 overflow-hidden">
		{#if activePanelId}
			<PanelContainer panelId={activePanelId} />
		{/if}
	</main>

	<MobileTabBar />
</div>

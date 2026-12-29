<!--
  The panels of a compact screen, under the thumb. Out of the way while typing:
  the keyboard already takes half the screen, and nobody switches panels then.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { PANEL_OPTIONS, setActiveMobilePanel, workspaceState } from '$frontend/stores/ui/workspace.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { getProjectsStatus } from '$frontend/stores/core/presence.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';

	// What the chats of this project are doing, for whoever is looking at another panel.
	const chatStatus = $derived(projectState.currentProject ? getProjectsStatus([projectState.currentProject.id]) : null);
</script>

{#if !viewport.keyboardOpen}
	<nav class="flex shrink-0 px-1 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800" aria-label="Panels">
		{#each PANEL_OPTIONS as option (option.id)}
			{@const active = workspaceState.activeMobilePanel === option.id}
			{@const status = option.id === 'chat' && !active ? chatStatus : null}
			<button
				type="button"
				class="flex-1 min-w-0 touch-row flex flex-col items-center justify-center gap-0.5 pt-1.5 pb-1 bg-transparent border-none cursor-pointer
					{active ? 'text-violet-600 dark:text-violet-400' : 'text-slate-500 dark:text-slate-400'}"
				onclick={() => setActiveMobilePanel(option.id)}
				aria-current={active ? 'page' : undefined}
				title={option.title}
			>
				<span class="relative flex items-center justify-center px-4 py-0.5 rounded-full transition-colors {active ? 'bg-violet-500/15' : ''}">
					<Icon name={option.icon} class="w-5 h-5" />
					{#if status}
						<span class="absolute top-0 right-2.5 w-2 h-2 rounded-full border border-white dark:border-slate-900 {status.color}" role="img" aria-label={status.label}></span>
					{/if}
				</span>
				<span class="max-w-full truncate text-xs {active ? 'font-semibold' : 'font-medium'}">{option.short}</span>
			</button>
		{/each}
	</nav>
{/if}

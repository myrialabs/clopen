<script lang="ts">
	/**
	 * Home: the user's own workspace for chatting with no project selected.
	 *
	 * Rendered on its own above the project list rather than inside it: Home is
	 * not a project among projects, so it is never sorted, pinned, archived,
	 * selected for bulk actions or deleted with them. It sits in the list's
	 * own row style, set apart by its mark and a divider below it.
	 */
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { isHomeProject } from '$shared/utils/home-project';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import type { Project } from '$shared/types/database/schema';
	import ProjectAvatar from './ProjectAvatar.svelte';
	import ProjectContextBar from './ProjectContextBar.svelte';

	interface Props {
		/** The narrow icon-only navigator. */
		collapsed?: boolean;
		/** Show worktree and layout under it while it is open (the sidebar, the phone's list). */
		contextBar?: boolean;
		onSwitchWorktree?: () => void;
		onSelect: (project: Project) => void;
	}

	const { collapsed = false, contextBar = false, onSwitchWorktree, onSelect }: Props = $props();

	const home = $derived(projectState.projects.find(isHomeProject) ?? null);
	const isCurrent = $derived(Boolean(home) && projectState.currentProject?.id === home?.id);
</script>

{#if home}
	{#if collapsed}
		<div class="flex flex-col items-center w-9 shrink-0 rounded-lg transition-colors {isCurrent ? 'pb-1 bg-violet-500/10 dark:bg-violet-500/20' : ''}">
			<button
				type="button"
				class="flex items-center justify-center w-9 h-8 pointer-coarse:h-10 shrink-0 bg-transparent border-none rounded-lg cursor-pointer transition-colors {isCurrent ? '' : 'hover:bg-violet-500/10'}"
				onclick={() => onSelect(home)}
				title="Home: chat without a project"
				aria-label="Home: chat without a project"
				aria-current={isCurrent ? 'page' : undefined}
			>
				<ProjectAvatar project={home} />
			</button>
			{#if isCurrent && contextBar}<ProjectContextBar collapsed />{/if}
		</div>
	{:else}
		<div class="pb-2 mb-1 border-b border-slate-200/70 dark:border-slate-800">
			<div class="rounded-lg transition-colors {isCurrent ? 'bg-violet-500/10 dark:bg-violet-500/20' : 'hover:bg-violet-500/10'}">
				<button
					type="button"
					class="touch-row flex items-center gap-2.5 w-full py-1.5 px-2 bg-transparent border-none rounded-lg text-left text-sm cursor-pointer {isCurrent ? 'text-slate-900 dark:text-slate-100' : 'text-slate-700 dark:text-slate-300'}"
					onclick={() => onSelect(home)}
					title="Chat with Clopen without picking a project"
					aria-current={isCurrent ? 'page' : undefined}
				>
					<ProjectAvatar project={home} class={viewport.isCompact ? 'w-9 h-9 rounded-lg' : undefined} />
					<span class="flex-1 min-w-0 truncate {viewport.isCompact ? 'text-base font-medium' : 'font-medium'}">Home</span>
					<span class="shrink-0 text-xs text-slate-400 dark:text-slate-500">No project</span>
				</button>
				{#if isCurrent && contextBar}
					<div class="{viewport.isCompact ? 'pl-11' : 'pl-9'} pr-1 pb-1"><ProjectContextBar onSwitch={onSwitchWorktree} /></div>
				{/if}
			</div>
		</div>
	{/if}
{/if}

<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';

	/**
	 * A Settings section with what applies everywhere first and what applies
	 * to the open project below it, on one page. It used to be a Global /
	 * project switch, which hid one half and left people unsure which they
	 * were editing; now both are in view, and the project part is a fold the
	 * user opens when they want it.
	 */
	interface Props {
		title: string;
		description: string;
		global: Snippet;
		project: Snippet<[string]>;
	}

	const { title, description, global, project }: Props = $props();

	const currentProject = $derived(projectState.currentProject);
	let projectOpen = $state(false);
</script>

<div class="space-y-5">
	<div class="min-w-0">
		<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1.5">{title}</h3>
		<p class="text-sm text-slate-600 dark:text-slate-500">{description}</p>
	</div>

	{@render global()}

	{#if currentProject}
		<div class="border border-slate-200 dark:border-slate-800 rounded-xl">
			<button
				type="button"
				class="flex items-center gap-2 w-full px-4 py-3 text-left"
				aria-expanded={projectOpen}
				onclick={() => (projectOpen = !projectOpen)}
			>
				<Icon name="lucide:folder-git-2" class="w-4 h-4 shrink-0 text-slate-400" />
				<span class="flex-1 min-w-0">
					<span class="block text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">Only in {currentProject.name}</span>
					<span class="block text-[11px] text-slate-400">Added on top of the above while you work in this project.</span>
				</span>
				<Icon name={projectOpen ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-4 h-4 shrink-0 text-slate-400" />
			</button>
			{#if projectOpen}
				<div class="px-4 pb-4">
					{#key currentProject.id}
						{@render project(currentProject.id)}
					{/key}
				</div>
			{/if}
		</div>
	{/if}
</div>

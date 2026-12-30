<!--
  A project's tile: its letters, Home's mark, or an icon when its folder is gone
  or it is archived. The dot shows only when its chats have something to say.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { getProjectsStatus } from '$frontend/stores/core/presence.svelte';
	import { projectAvatar } from '$frontend/stores/ui/project-avatars.svelte';
	import { isProjectArchived } from '$frontend/stores/ui/project-selection.svelte';
	import { isHomeProject } from '$shared/utils/home-project';
	import type { Project } from '$shared/types/database/schema';
	import HomeMark from './HomeMark.svelte';

	interface Props {
		project: Project;
		/** Size and rounding of the tile. */
		class?: string;
	}

	const { project, class: size = 'w-7 h-7 rounded-md text-xs' }: Props = $props();

	const fill = 'w-full h-full rounded-[inherit]';
	const avatar = $derived(projectAvatar(project.id));
	const status = $derived(getProjectsStatus([project.id]));
</script>

<span class="relative flex shrink-0">
	{#if isHomeProject(project)}
		<HomeMark class={size} />
	{:else}
		<!-- The tint sits on the page's own colour, so a highlighted row does not muddy it. -->
		<span class="flex {size} bg-white dark:bg-slate-900">
			{#if project.missing}
				<span class="flex items-center justify-center {fill} bg-amber-500/15 text-amber-600 dark:text-amber-400"><Icon name="lucide:folder-x" class="w-[58%] h-[58%]" /></span>
			{:else if isProjectArchived(project.id)}
				<span class="flex items-center justify-center {fill} bg-slate-500/15 text-slate-500 dark:text-slate-400"><Icon name="lucide:archive" class="w-[58%] h-[58%]" /></span>
			{:else}
				<span class="flex items-center justify-center font-semibold {fill} {avatar.colour}" aria-hidden="true">{avatar.initials}</span>
			{/if}
		</span>
	{/if}
	{#if status}
		<span
			class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white dark:border-slate-900 {status.color}"
			role="img"
			aria-label={status.label}
			title={status.label}
		></span>
	{/if}
</span>

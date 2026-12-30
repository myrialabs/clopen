import { projectState } from '$frontend/stores/core/projects.svelte';
import { projectAvatars, sharedProjectNames, type ProjectAvatar } from '$frontend/utils/project-avatar';

const avatars = $derived(projectAvatars(projectState.projects));
const sharedNames = $derived(sharedProjectNames(projectState.projects));

export function projectAvatar(projectId: string): ProjectAvatar {
	return avatars.get(projectId) ?? { initials: '?', colour: 'bg-slate-500/15 text-slate-600 dark:text-slate-300' };
}

/** Another project has this name too, so its path is needed to tell them apart. */
export function isSharedProjectName(name: string): boolean {
	return sharedNames.has(name);
}

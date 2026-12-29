/**
 * Adding a folder as a project from the folder dialog. The desktop and mobile
 * navigators both host that dialog and both end up here, so a new project
 * reaches the list — and the group it was added from — the same way.
 */

import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import { addProject, projectState, setCurrentProject } from '$frontend/stores/core/projects.svelte';
import { showError } from '$frontend/stores/ui/notification.svelte';
import { projectGroupsState } from '$frontend/stores/ui/project-groups.svelte';
import { moveProjectsToSection } from '$frontend/stores/ui/project-selection.svelte';
import { closeNewProjectDialog, quickPanelsState } from '$frontend/stores/ui/quick-panels.svelte';

/** Open the project at `path`, adding it first if it is not in the list yet. */
export async function addProjectFromFolder(path: string): Promise<void> {
	// Read before closing: the dialog forgets its group when it closes.
	const groupId = quickPanelsState.newProjectGroupId;
	closeNewProjectDialog();

	try {
		let project = projectState.projects.find((p) => p.path === path);
		if (!project) {
			const created = await ws.http('projects:create', { path });
			// The server may answer with a project already listed under another spelling of the path.
			project = projectState.projects.find((p) => p.id === created.id);
			if (!project) {
				addProject(created);
				project = created;
			}
		}
		if (!project) return;
		// The group may have been deleted on the way.
		if (groupId && projectGroupsState.groups.some((group) => group.id === groupId)) {
			moveProjectsToSection([project.id], groupId);
		}
		await setCurrentProject(project);
	} catch (error) {
		debug.error('workspace', 'Failed to create project:', error);
		showError('Error', 'Failed to create project');
	}
}

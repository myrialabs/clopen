/**
 * The menu of one project in the sidebar — its ⋮ button, a right-click, a
 * long-press. The desktop and mobile navigators both open this one, so they
 * always offer the same actions; each passes in only what it owns, the
 * dialogs it hosts and what to close when a project opens.
 */

import ws from '$frontend/utils/ws';
import { copyText } from '$frontend/utils/clipboard';
import { debug } from '$shared/utils/logger';
import type { Project } from '$shared/types/database/schema';
import { isHomeProject } from '$shared/utils/home-project';
import { menuPoint, openRowMenu, type RowAction, type RowActionEntry } from '$frontend/stores/ui/row-menu.svelte';
import { showError, showInfo, showSuccess } from '$frontend/stores/ui/notification.svelte';
import { openLocateProject, openRenameProject } from '$frontend/stores/ui/project-move.svelte';
import { openProjectGroupPicker } from '$frontend/stores/ui/project-groups.svelte';
import {
	archiveProjects,
	isProjectArchived,
	isProjectPinned,
	restoreProjects,
	toggleProjectPin
} from '$frontend/stores/ui/project-selection.svelte';
import { newChatIn, openTerminalIn } from './project-actions';

interface ProjectMenuHost {
	/** The project is about to open; a navigator covering the workspace closes. */
	onOpen?: () => void;
	onDetails: () => void;
	onDelete: () => void;
}

interface RepositoryAddress {
	/** Null when the service has no known web page. */
	webUrl: string | null;
	url: string;
}

async function readRepository(project: Project): Promise<RepositoryAddress | null> {
	try {
		return await ws.http('projects:repository', { id: project.id });
	} catch (error) {
		debug.warn('project', 'Failed to read project repository:', error);
		return null;
	}
}

async function copy(text: string): Promise<void> {
	if (await copyText(text)) showInfo('Copied', `"${text}" copied to clipboard`);
	else showError('Copy Failed', 'The browser did not allow copying to the clipboard');
}

function archive(project: Project): void {
	// Archive is list organisation only: sessions and data are untouched.
	if (archiveProjects([project.id]).length === 0) return;
	showSuccess('Project archived', `"${project.name}" moved to Archived`, 4000);
}

function restore(project: Project): void {
	if (restoreProjects([project.id]).length === 0) return;
	showSuccess('Project restored', `"${project.name}" moved back to the list`, 4000);
}

/** `repository` is undefined while it is still being read. */
function menuEntries(
	project: Project,
	repository: RepositoryAddress | null | undefined,
	host: ProjectMenuHost,
	point: { x: number; y: number }
): RowActionEntry[] {
	const loading = repository === undefined;
	const webUrl = repository?.webUrl;
	const address = webUrl ?? repository?.url;

	// Nothing opens in a folder that is gone; its path can still be copied.
	const open: RowAction[] = [];
	if (!project.missing) {
		open.push(
			{ id: 'new-chat', label: 'New chat', icon: 'lucide:message-square-plus', run: () => { host.onOpen?.(); void newChatIn(project); } },
			{ id: 'terminal', label: 'Open terminal', icon: 'lucide:square-terminal', run: () => { host.onOpen?.(); void openTerminalIn(project); } }
		);
		if (loading || webUrl) {
			open.push({ id: 'repository', label: 'Open repository', icon: 'lucide:external-link', busy: loading,
				run: () => { if (webUrl) window.open(webUrl, '_blank', 'noopener,noreferrer'); } });
		}
	}

	const copies: RowAction[] = [
		{ id: 'copy-path', label: 'Copy path', icon: 'lucide:copy', run: () => void copy(project.path) },
		{ id: 'copy-name', label: 'Copy name', icon: 'lucide:type', run: () => void copy(project.name) }
	];
	if (loading || address) {
		copies.push({ id: 'copy-repository', label: 'Copy repository URL', icon: 'lucide:link', busy: loading,
			run: () => { if (address) void copy(address); } });
	}

	const organise: RowAction[] = [];
	if (!isHomeProject(project)) {
		organise.push(project.missing
			? { id: 'locate', label: 'Locate folder…', icon: 'lucide:folder-search', run: () => openLocateProject(project) }
			: { id: 'rename', label: 'Rename', icon: 'lucide:pencil', run: () => openRenameProject(project) });
	}
	const group: RowAction = { id: 'group', label: 'Move to group…', icon: 'lucide:folder-input',
		run: () => openProjectGroupPicker([project.id], point.x, point.y) };
	if (isProjectArchived(project.id)) {
		organise.push({ id: 'restore', label: 'Restore', icon: 'lucide:archive-restore', run: () => restore(project) }, group);
	} else {
		const pinned = isProjectPinned(project.id);
		organise.push(
			{ id: 'pin', label: pinned ? 'Unpin' : 'Pin', icon: pinned ? 'lucide:pin-off' : 'lucide:pin', run: () => toggleProjectPin(project.id) },
			group,
			{ id: 'archive', label: 'Archive', icon: 'lucide:archive', run: () => archive(project) }
		);
	}

	return [
		...open,
		{ separator: true },
		...copies,
		{ separator: true },
		...organise,
		{ separator: true },
		{ id: 'info', label: 'Details', icon: 'lucide:info', run: host.onDetails },
		{ id: 'delete', label: 'Delete', icon: 'lucide:trash-2', danger: true, run: host.onDelete }
	];
}

export function openProjectMenu(project: Project, event: MouseEvent, host: ProjectMenuHost): void {
	event.preventDefault();
	event.stopPropagation();
	const point = menuPoint(event);
	const update = openRowMenu(menuEntries(project, project.missing ? null : undefined, host, point), project.name, point.x, point.y);
	if (project.missing) return;
	void readRepository(project).then((address) => update(menuEntries(project, address, host, point)));
}

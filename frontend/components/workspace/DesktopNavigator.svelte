<script lang="ts">
	import { fade, slide } from 'svelte/transition';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import HomeProjectEntry from './HomeProjectEntry.svelte';
	import ProjectGroupHeader from './ProjectGroupHeader.svelte';
	import {
		projectState,
		setCurrentProject,
		removeProject,
		addProject,
		reorderProjects
	} from '$frontend/stores/core/projects.svelte';
	import { workspaceState, toggleNavigator } from '$frontend/stores/ui/workspace.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
	import { openRenameProject, openLocateProject } from '$frontend/stores/ui/project-move.svelte';
	import { isHomeProject } from '$shared/utils/home-project';
	import { projectStatusService } from '$frontend/services/project';
	import { getProjectStatusColor } from '$frontend/stores/core/presence.svelte';
	import type { Project } from '$shared/types/database/schema';
	import { debug } from '$shared/utils/logger';
	import { settings } from '$frontend/stores/features/settings.svelte';
	import FolderBrowser from '$frontend/components/common/form/FolderBrowser.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import ViewMenu from '$frontend/components/workspace/ViewMenu.svelte';
	import ToolsMenu from '$frontend/components/workspace/ToolsMenu.svelte';
	import WorktreeSwitcher from '$frontend/components/worktree/WorktreeSwitcher.svelte';
	import QuickSearchButton from '$frontend/components/workspace/QuickSearchButton.svelte';
	import TunnelModal from '$frontend/components/tunnel/TunnelModal.svelte';
	import RemoteAccessPanel from '$frontend/components/remote-access/RemoteAccessPanel.svelte';
	import DbClientModal from '$frontend/components/db-client/DbClientModal.svelte';
	import SshClientModal from '$frontend/components/ssh-client/SshClientModal.svelte';
	import PortsModal from '$frontend/components/ports/PortsModal.svelte';
	import ContainersModal from '$frontend/components/containers/ContainersModal.svelte';
	import MemoryModal from '$frontend/components/memory/MemoryModal.svelte';
	import NotesModal from '$frontend/components/notes/NotesModal.svelte';
	import DeploymentsModal from '$frontend/components/deployments/DeploymentsModal.svelte';
	import SettingButton from '$frontend/components/settings/SettingButton.svelte';
	import ProjectInfoModal from '$frontend/components/workspace/ProjectInfoModal.svelte';
	import ContextMenu, { type ContextMenuItem } from '$frontend/components/common/overlay/ContextMenu.svelte';
	import {
		projectSelectionState,
		enterSelectionMode,
		exitSelectionMode,
		toggleProjectSelection,
		toggleSelectAllProjects,
		areAllSelected,
		retainSelection,
		isProjectSelected,
		isProjectPinned,
		toggleProjectPin,
		archiveProjects,
		restoreProjects,
		pruneProject,
		listedProjects,
		isProjectArchived,
		moveProjectsToSection,
		projectSectionId
	} from '$frontend/stores/ui/project-selection.svelte';
	import {
		projectGroupsState,
		getProjectGroup,
		openCreateProjectGroup,
		openProjectGroupPicker,
		toggleProjectGroupCollapsed,
		groupRowDuration
	} from '$frontend/stores/ui/project-groups.svelte';
	import {
		ARCHIVED_ID,
		UNGROUPED_ID,
		groupInitials,
		groupSections,
		isBuiltinGroup,
		type ProjectSection
	} from '$frontend/utils/project-groups';
	import ws from '$frontend/utils/ws';
	import {
		quickPanelsState,
		openNewProjectDialog,
		closeNewProjectDialog,
		openRemoteAccessDialog,
		closeRemoteAccessDialog,
		openTunnelDialog,
		closeTunnelDialog,
		openDbClientDialog,
		closeDbClientDialog,
		openSshClientDialog,
		closeSshClientDialog,
		openPortsDialog,
		closeContainersDialog,
		openContainersDialog,
		closePortsDialog,
		openMemoryDialog,
		closeMemoryDialog,
		openNotesDialog,
		closeNotesDialog,
		openDeploymentsDialog,
		closeDeploymentsDialog
	} from '$frontend/stores/ui/quick-panels.svelte';

	// State
	let showDeleteDialog = $state(false);
	let projectToDelete = $state<Project | null>(null);
	let showBulkDeleteDialog = $state(false);
	let bulkDeleting = $state(false);
	let showProjectInfo = $state(false);
	let projectInfoProject = $state<Project | null>(null);
	let searchQuery = $state('');
	let hoveredProject = $state<Project | null>(null);
	let tooltipY = $state(0);
	let tooltipX = $state(0);
	let draggedProjectId = $state<string | null>(null);
	let dragOverProjectId = $state<string | null>(null);
	let expandedListEl = $state<HTMLElement>();
	let contextMenuProject = $state<Project | null>(null);
	let contextMenuX = $state(0);
	let contextMenuY = $state(0);
	let contextMenuArchived = $state(false);
	let collapsedListEl = $state<HTMLElement>();

	// Derived
	const isCollapsed = $derived(workspaceState.navigatorCollapsed);
	const currentProjectId = $derived(projectState.currentProject?.id);
	const navigatorWidth = $derived(
		workspaceState.navigatorCollapsed ? 48 : Math.round(workspaceState.navigatorWidth * (settings.fontSize / 13))
	);
	const selectionActive = $derived(projectSelectionState.active);
	const selectionCount = $derived(projectSelectionState.selectedIds.length);

	const searching = $derived(Boolean(searchQuery.trim()));
	const hasUserGroups = $derived(projectGroupsState.groups.some((g) => !isBuiltinGroup(g.id)));
	const dragging = $derived(draggedProjectId !== null);

	// A group's name matches too, so typing "office" lists every project in it.
	function matchesSearch(p: Project): boolean {
		if (!searchQuery.trim()) return true;
		const query = searchQuery.toLowerCase();
		return (
			p.name.toLowerCase().includes(query) ||
			p.path.toLowerCase().includes(query) ||
			Boolean(getProjectGroup(p.id)?.name.toLowerCase().includes(query))
		);
	}

	// Every listed project (archived included), pinned on top.
	const filteredProjects = $derived(() => {
		return listedProjects(projectState.projects.filter(matchesSearch));
	});

	/**
	 * Whether a section shows at all. User groups always do (a fresh one must
	 * be visible to drop into); the built-ins only when they hold something,
	 * or while a project is dragged so they can take it. Searching hides every
	 * section without a match.
	 */
	function sectionVisible(section: ProjectSection<Project>): boolean {
		if (section.projects.length > 0) return true;
		if (searching) return false;
		return !isBuiltinGroup(section.group.id) || dragging;
	}

	/**
	 * "No group" only gets a header once there is a user group to tell it
	 * apart from; until then its projects are simply the list.
	 */
	function sectionHasHeader(section: ProjectSection<Project>): boolean {
		return section.group.id !== UNGROUPED_ID || hasUserGroups;
	}

	// The list split into sections. While searching every section shows open,
	// so no result sits in a fold.
	const sections = $derived(
		groupSections(filteredProjects(), projectGroupsState.groups, isProjectArchived).filter(sectionVisible)
	);

	// Same split for the icon-only sidebar, which has no search.
	const collapsedSections = $derived(
		groupSections(listedProjects(projectState.projects), projectGroupsState.groups, isProjectArchived).filter(
			sectionVisible
		)
	);

	/**
	 * Rows a section shows. A folded section still shows the open project, so
	 * folding never hides where the user is.
	 */
	function sectionRows(section: ProjectSection<Project>): Project[] {
		if (!section.group.collapsed || searching || !sectionHasHeader(section)) return section.projects;
		return section.projects.filter((p) => p.id === currentProjectId);
	}

	// What the selection toolbar counts and acts on: the rows on screen, so a
	// bulk action never reaches a project folded away inside a group.
	const shownProjects = $derived(sections.flatMap((section) => sectionRows(section)));

	const allVisibleSelected = $derived(
		shownProjects.length > 0 && areAllSelected(shownProjects.map((p) => p.id))
	);

	// Searching narrows the list the toolbar counts against, so drop picks that
	// scrolled out of reach — otherwise the counter reads "4/1" and a bulk
	// action would hit projects the user can no longer see.
	$effect(() => {
		retainSelection(shownProjects.map((p) => p.id));
	});

	let selectAllEl = $state<HTMLInputElement | undefined>();

	// Partial selection renders the Select All checkbox as indeterminate.
	$effect(() => {
		if (selectAllEl) {
			selectAllEl.indeterminate = selectionCount > 0 && !allVisibleSelected;
		}
	});

	const bulkDeleteProjects = $derived(
		projectSelectionState.selectedIds
			.map((id) => projectState.projects.find((p) => p.id === id))
			.filter((p): p is Project => Boolean(p))
	);

	const contextMenuPinned = $derived(isProjectPinned(contextMenuProject?.id));
	const contextMenuMovable = $derived(Boolean(contextMenuProject) && !isHomeProject(contextMenuProject));
	const contextMenuItems = $derived<ContextMenuItem[]>([
		...(contextMenuMovable
			? [
					contextMenuProject?.missing
						? ({ id: 'locate', label: 'Locate folder…', icon: 'lucide:folder-search' } as ContextMenuItem)
						: ({ id: 'rename', label: 'Rename', icon: 'lucide:pencil' } as ContextMenuItem)
				]
			: []),
		...(contextMenuArchived
			? [
					{ id: 'restore', label: 'Restore', icon: 'lucide:archive-restore' } as ContextMenuItem,
					{ id: 'group', label: 'Move to group…', icon: 'lucide:folder-input' } as ContextMenuItem
				]
			: [
					contextMenuPinned
						? ({ id: 'pin', label: 'Unpin', icon: 'lucide:pin-off' } as ContextMenuItem)
						: ({ id: 'pin', label: 'Pin', icon: 'lucide:pin' } as ContextMenuItem),
					{ id: 'group', label: 'Move to group…', icon: 'lucide:folder-input' } as ContextMenuItem,
					{ id: 'archive', label: 'Archive', icon: 'lucide:archive' } as ContextMenuItem
				]),
		{ id: 'info', label: 'Details', icon: 'lucide:info' },
		{ id: 'delete', label: 'Delete', icon: 'lucide:trash-2', danger: true }
	]);

	// Auto-scroll the active project into view — covers both clicking it directly
	// and switching to it from elsewhere (e.g. the Command Palette).
	$effect(() => {
		const id = currentProjectId;
		const collapsed = isCollapsed;
		if (!id) return;
		requestAnimationFrame(() => {
			const container = collapsed ? collapsedListEl : expandedListEl;
			const el = container?.querySelector(`[data-project-id="${CSS.escape(id)}"]`);
			el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
		});
	});

	// Select project (one whose folder is gone opens the Locate/Remove dialog instead)
	async function selectProject(project: Project) {
		await setCurrentProject(project);
		projectStatusService.startTracking(project.id);

		// Update last opened (handled by projects:get in setCurrentProject)
	}

	// Create project from folder
	async function createProjectFromFolder(folderPath: string, folderName: string) {
		try {
			closeNewProjectDialog();

			// Check if already exists
			const existing = projectState.projects.find((p) => p.path === folderPath);
			if (existing) {
				await selectProject(existing);
				return;
			}

			const newProject = await ws.http('projects:create', { path: folderPath });

			addProject(newProject);
			await setCurrentProject(newProject);
		} catch (error) {
			debug.error('workspace', 'Failed to create project:', error);
			addNotification({
				type: 'error',
				title: 'Error',
				message: 'Failed to create project',
				duration: 5000
			});
		}
	}

	// Delete project
	let deletingProject = $state(false);

	async function confirmDeleteProject(mode: 'remove' | 'full') {
		if (!projectToDelete || deletingProject) return;
		const deleteId = projectToDelete.id!;
		deletingProject = true;

		try {
			await ws.http('projects:delete', { id: deleteId, mode });
			removeProject(deleteId);
			pruneProject(deleteId);
			showDeleteDialog = false;
			projectToDelete = null;
		} catch (error) {
			debug.error('workspace', 'Failed to delete project:', error);
			addNotification({
				type: 'error',
				title: 'Error',
				message: 'Failed to delete project',
				duration: 5000
			});
		} finally {
			deletingProject = false;
		}
	}

	// Status color for project indicator — uses shared helper from presence store

	// Close delete dialog
	function closeDeleteDialog() {
		showDeleteDialog = false;
		projectToDelete = null;
	}

	function closeProjectInfo() {
		showProjectInfo = false;
	}

	function openProjectContextMenu(project: Project, event: MouseEvent) {
		event.preventDefault();
		event.stopPropagation();
		hideProjectTooltip();
		contextMenuX = event.clientX;
		contextMenuY = event.clientY;
		contextMenuProject = project;
		contextMenuArchived = isProjectArchived(project.id);
	}

	function closeProjectContextMenu() {
		contextMenuProject = null;
		contextMenuArchived = false;
	}

	function archiveSingleProject(project: Project) {
		// Archive is local-only: the project leaves the main list for the
		// Archived section, sessions and data are untouched.
		const done = archiveProjects([project.id]);
		if (done.length === 0) return;
		addNotification({
			type: 'success',
			title: 'Project archived',
			message: `"${project.name}" moved to Archived`,
			duration: 4000
		});
	}

	function restoreSingleProject(project: Project) {
		const done = restoreProjects([project.id]);
		if (done.length === 0) return;
		addNotification({
			type: 'success',
			title: 'Project restored',
			message: `"${project.name}" moved back to the list`,
			duration: 4000
		});
	}

	function handleContextMenuSelect(action: string) {
		const project = contextMenuProject;
		if (!project) return;
		if (action === 'info') {
			projectInfoProject = project;
			showProjectInfo = true;
		} else if (action === 'rename') {
			openRenameProject(project);
		} else if (action === 'locate') {
			openLocateProject(project);
		} else if (action === 'pin') {
			toggleProjectPin(project.id);
		} else if (action === 'group') {
			openProjectGroupPicker([project.id], contextMenuX, contextMenuY);
		} else if (action === 'archive') {
			archiveSingleProject(project);
		} else if (action === 'restore') {
			restoreSingleProject(project);
		} else if (action === 'delete') {
			projectToDelete = project;
			showDeleteDialog = true;
		}
	}

	// Header checkbox toggles: select visible when partial/none, clear when all selected.
	// Clearing stays in Selection Mode (0/N); exiting is exclusively via ✕.
	function handleToggleSelectAll() {
		toggleSelectAllProjects(shownProjects.map((p) => p.id));
	}

	function handleBulkDeleteClick() {
		if (selectionCount === 0 || bulkDeleting) return;
		showBulkDeleteDialog = true;
	}

	function closeBulkDeleteDialog() {
		if (bulkDeleting) return;
		showBulkDeleteDialog = false;
	}

	async function confirmBulkDelete() {
		if (bulkDeleting || selectionCount === 0) return;
		const ids = [...projectSelectionState.selectedIds];
		bulkDeleting = true;
		let deleted = 0;
		try {
			for (const id of ids) {
				try {
					// Delete = full removal with all data; Archive stays a local move.
					await ws.http('projects:delete', { id, mode: 'full' });
					removeProject(id);
					pruneProject(id);
					deleted++;
				} catch (error) {
					// One failure must not strand the rest of the batch; the ones
					// that failed stay selected so the user can retry just those.
					debug.error('workspace', `Failed to delete project ${id}:`, error);
				}
			}
		} finally {
			bulkDeleting = false;
		}

		const failed = ids.length - deleted;
		if (deleted > 0) {
			addNotification({
				type: 'success',
				title: 'Projects deleted',
				message: `${deleted} project${deleted === 1 ? '' : 's'} deleted`,
				duration: 4000
			});
		}
		if (failed > 0) {
			addNotification({
				type: 'error',
				title: 'Error',
				message: `Failed to delete ${failed} project${failed === 1 ? '' : 's'}`,
				duration: 5000
			});
			return;
		}
		showBulkDeleteDialog = false;
		exitSelectionMode();
	}

	function handleBulkArchive() {
		if (selectionCount === 0) return;
		// Local-only move to the Archived section — one notification, no backend call.
		const done = archiveProjects([...projectSelectionState.selectedIds]);
		if (done.length === 0) return;
		addNotification({
			type: 'success',
			title: 'Projects archived',
			message: `${done.length} project${done.length === 1 ? '' : 's'} moved to Archived`,
			duration: 4000
		});
	}

	function handleBulkGroup(event: MouseEvent) {
		if (selectionCount === 0) return;
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		openProjectGroupPicker([...projectSelectionState.selectedIds], rect.left, rect.bottom, exitSelectionMode);
	}

	// Get project initials (max 2 characters)
	function getProjectInitials(name: string): string {
		const words = name.trim().split(/[\s-_]+/);
		if (words.length >= 2) {
			// Multiple words: take first letter of first 2 words
			return (words[0][0] + words[1][0]).toUpperCase();
		}
		// Single word: take first 2 letters
		return name.substring(0, 2).toUpperCase();
	}

	function showProjectTooltip(project: Project, event: MouseEvent) {
		const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
		tooltipX = rect.right + 8;
		tooltipY = rect.top + rect.height / 2;
		hoveredProject = project;
	}

	function hideProjectTooltip() {
		hoveredProject = null;
	}

	function canReorderProjects() {
		if (selectionActive) return false;
		return !searchQuery.trim() && projectState.projects.length > 1;
	}

	function handleProjectDragStart(event: DragEvent, projectId: string) {
		if (!canReorderProjects()) {
			event.preventDefault();
			return;
		}
		draggedProjectId = projectId;
		if (event.dataTransfer) {
			event.dataTransfer.effectAllowed = 'move';
			event.dataTransfer.setData('text/plain', projectId);
		}
	}

	function handleProjectDragOver(event: DragEvent, projectId: string) {
		if (!canReorderProjects() || draggedProjectId === projectId) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
		dragOverProjectId = projectId;
	}

	function handleProjectDragLeave(projectId: string) {
		if (dragOverProjectId === projectId) {
			dragOverProjectId = null;
		}
	}

	function handleProjectDrop(event: DragEvent, targetProjectId: string) {
		if (!canReorderProjects()) return;
		event.preventDefault();
		const sourceProjectId = draggedProjectId;
		draggedProjectId = null;
		dragOverProjectId = null;
		if (!sourceProjectId || sourceProjectId === targetProjectId) return;
		reorderProjects(sourceProjectId, targetProjectId);
		// Dropping onto a row in another section also moves the project there
		// — into Archived archives it, out of Archived restores it.
		const targetSectionId = projectSectionId(targetProjectId);
		if (projectSectionId(sourceProjectId) !== targetSectionId) {
			moveProjectsToSection([sourceProjectId], targetSectionId);
		}
	}

	function handleGroupHeaderDrop(sectionId: string) {
		const sourceProjectId = draggedProjectId;
		draggedProjectId = null;
		dragOverProjectId = null;
		if (sourceProjectId && projectSectionId(sourceProjectId) !== sectionId) {
			moveProjectsToSection([sourceProjectId], sectionId);
		}
	}

	function handleProjectDragEnd() {
		draggedProjectId = null;
		dragOverProjectId = null;
	}
</script>

<!-- Project Navigator Sidebar -->
<aside
	class="shrink-0 h-full bg-white dark:bg-slate-900/95 border-r border-slate-200 dark:border-slate-800 transition-[width] duration-200 z-20"
	style="width: {navigatorWidth}px"
	aria-label="Project Navigator"
>
	<nav
		class="flex flex-col h-full bg-white dark:bg-slate-900/95 transition-all duration-200 {isCollapsed
			? 'items-center'
			: ''}"
	>
		<!-- Header -->
		<header
			class="flex items-center justify-between p-4 border-b border-slate-200 dark:border-slate-800 {isCollapsed
				? 'justify-center px-2'
				: ''}"
		>
			{#if !isCollapsed}
				<div class="flex items-center gap-2.5" in:fade={{ duration: 150 }}>
					<img src="/favicon.svg" alt="Clopen" class="w-8 h-8 rounded-lg" />
					<span class="text-base font-semibold text-slate-900 dark:text-slate-100">Clopen</span>
				</div>
			{/if}

			<button
				type="button"
				class="flex items-center justify-center w-8 h-8 bg-transparent border-none rounded-lg text-slate-500 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100"
				onclick={toggleNavigator}
				aria-label={isCollapsed ? 'Expand navigator' : 'Collapse navigator'}
				title={isCollapsed ? 'Expand' : 'Collapse'}
			>
				<Icon
					name={isCollapsed ? 'lucide:panel-left-open' : 'lucide:panel-left-close'}
					class="w-5 h-5"
				/>
			</button>
		</header>

		{#if !isCollapsed}
			<!-- Search -->
			<div
				class="flex items-center gap-2 mx-4 my-3 py-2 px-3 bg-slate-100/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-800 rounded-xl transition-colors focus-within:border-violet-400/60 focus-within:bg-white dark:focus-within:bg-slate-800 focus-within:ring-2 focus-within:ring-violet-500/15"
				in:fade={{ duration: 150 }}
			>
				<Icon name="lucide:search" class="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0" />
				<input
					type="text"
					bind:value={searchQuery}
					placeholder="Search projects..."
					class="flex-1 min-w-0 bg-transparent border-none outline-none text-slate-900 dark:text-slate-100 text-sm placeholder:text-slate-400 dark:placeholder:text-slate-500"
				/>
				{#if searchQuery}
					<button
						type="button"
						class="flex items-center justify-center w-5 h-5 shrink-0 bg-slate-500/10 hover:bg-slate-500/20 border-none rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 cursor-pointer transition-colors"
						onclick={() => (searchQuery = '')}
						aria-label="Clear search"
					>
						<Icon name="lucide:x" class="w-3 h-3" />
					</button>
				{/if}
			</div>

			<!-- Home: chat without a project. Always first, never part of the list below. -->
			<div class="px-3 pb-1" in:fade={{ duration: 150 }}>
				<HomeProjectEntry onSelect={selectProject} />
			</div>

			<!-- Projects List -->
			<div class="flex-1 flex flex-col min-h-0 px-3" in:fade={{ duration: 150 }}>
				{#if !selectionActive}
					<div
						class="flex items-center justify-between py-2 px-1 text-xs font-semibold text-slate-600 dark:text-slate-500 uppercase tracking-wider"
					>
						<span>Projects</span>
						<div class="flex items-center gap-1">
							<button
								type="button"
								class="flex items-center justify-center w-6 h-6 bg-transparent border-none rounded-md text-slate-600 dark:text-slate-500 cursor-pointer transition-all duration-150 hover:bg-violet-500/20 hover:text-violet-600"
								onclick={() => openCreateProjectGroup()}
								aria-label="New group"
								title="New group"
							>
								<Icon name="lucide:folder-tree" class="w-4 h-4" />
							</button>
							<button
								type="button"
								class="flex items-center justify-center w-6 h-6 bg-transparent border-none rounded-md text-slate-600 dark:text-slate-500 cursor-pointer transition-all duration-150 hover:bg-violet-500/20 hover:text-violet-600"
								onclick={enterSelectionMode}
								aria-label="Select projects"
								title="Select projects"
							>
								<Icon name="lucide:list-checks" class="w-4 h-4" />
							</button>
							<button
								type="button"
								class="flex items-center justify-center w-6 h-6 bg-transparent border-none rounded-md text-slate-600 dark:text-slate-500 cursor-pointer transition-all duration-150 hover:bg-violet-500/20 hover:text-violet-600"
								onclick={openNewProjectDialog}
								aria-label="Add project"
								title="Add project"
							>
								<Icon name="lucide:plus" class="w-4 h-4" />
							</button>
						</div>
					</div>
				{:else}
					<!-- Selection toolbar: count left, icon-only actions right. Wraps on narrow sidebars. -->
					<div
						class="mb-2 flex flex-wrap items-center gap-x-1 gap-y-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2 py-1.5"
					>
						<input
							type="checkbox"
							bind:this={selectAllEl}
							checked={allVisibleSelected}
							onchange={handleToggleSelectAll}
							disabled={shownProjects.length === 0}
							class="h-4 w-4 shrink-0 rounded accent-violet-600 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
							aria-label="Select all projects"
							title="Select all / clear all"
						/>
						<span
							class="shrink-0 px-1 text-xs font-semibold text-slate-600 dark:text-slate-300 tabular-nums"
							aria-live="polite"
							title="{selectionCount} of {shownProjects.length} selected"
						>{selectionCount}/{shownProjects.length}</span>
						<div class="ml-auto flex shrink-0 items-center gap-0.5">
							<button
								type="button"
								class="flex items-center justify-center w-7 h-7 bg-transparent border-none rounded-md text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-40 disabled:pointer-events-none"
								onclick={handleBulkGroup}
								disabled={selectionCount === 0 || bulkDeleting}
								aria-label="Move selected projects to a group"
								title="Move to group"
							>
								<Icon name="lucide:folder-input" class="w-4 h-4" />
							</button>
							<button
								type="button"
								class="flex items-center justify-center w-7 h-7 bg-transparent border-none rounded-md text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-40 disabled:pointer-events-none"
								onclick={handleBulkArchive}
								disabled={selectionCount === 0 || bulkDeleting}
								aria-label="Archive selected projects"
								title="Archive selected"
							>
								<Icon name="lucide:archive" class="w-4 h-4" />
							</button>
							<button
								type="button"
								class="flex items-center justify-center w-7 h-7 bg-transparent border-none rounded-md text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-40 disabled:pointer-events-none"
								onclick={handleBulkDeleteClick}
								disabled={selectionCount === 0 || bulkDeleting}
								aria-label="Delete selected projects"
								title="Delete selected"
							>
								<Icon name="lucide:trash-2" class="w-4 h-4" />
							</button>
							<button
								type="button"
								class="flex items-center justify-center w-7 h-7 bg-transparent border-none rounded-md text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200"
								onclick={exitSelectionMode}
								aria-label="Close selection mode"
								title="Close selection mode"
							>
								<Icon name="lucide:x" class="w-4 h-4" />
							</button>
						</div>
					</div>
				{/if}

				{#snippet projectRow(project: Project)}
					<div
						data-project-id={project.id}
						class="flex items-center gap-2.5 py-2.5 px-3 bg-transparent border-none rounded-lg text-slate-600 dark:text-slate-400 text-sm text-left cursor-pointer transition-all duration-150 relative group
							hover:bg-violet-500/10
							{draggedProjectId === project.id ? 'opacity-50' : ''}
							{dragOverProjectId === project.id ? 'ring-1 ring-inset ring-violet-400/60 bg-violet-500/10' : ''}
							{!selectionActive && currentProjectId === project.id
							? 'bg-violet-500/10 dark:bg-violet-500/20 text-slate-900 dark:text-slate-100'
							: ''}"
						role="button"
						title={project.path}
						tabindex="0"
						draggable={canReorderProjects()}
						ondragstart={(event) => handleProjectDragStart(event, project.id)}
						ondragover={(event) => handleProjectDragOver(event, project.id)}
						ondragleave={() => handleProjectDragLeave(project.id)}
						ondrop={(event) => handleProjectDrop(event, project.id)}
						ondragend={handleProjectDragEnd}
						onclick={() => (selectionActive ? toggleProjectSelection(project.id) : selectProject(project))}
						oncontextmenu={(event) => openProjectContextMenu(project, event)}
						onkeydown={(e) => {
							if (e.key !== 'Enter') return;
							if (selectionActive) toggleProjectSelection(project.id);
							else selectProject(project);
						}}
					>
						{#if selectionActive}
							<input
								type="checkbox"
								checked={isProjectSelected(project.id)}
								onclick={(e) => {
									e.stopPropagation();
									toggleProjectSelection(project.id);
								}}
								class="w-4 h-4 shrink-0 accent-violet-600 cursor-pointer"
								aria-label="Select {project.name}"
							/>
						{:else}
							<div class="relative shrink-0">
								<Icon
									name={project.missing
										? 'lucide:folder-x'
										: isProjectArchived(project.id)
											? 'lucide:archive'
											: 'lucide:folder'}
									class="w-4 h-4 {project.missing ? 'text-amber-500' : ''} {canReorderProjects() ? 'group-hover:hidden' : ''}"
								/>
								{#if canReorderProjects()}
									<Icon
										name="lucide:grip-vertical"
										class="hidden w-4 h-4 group-hover:block"
									/>
								{/if}
								<span
									class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-slate-50 dark:border-slate-900/95 {canReorderProjects() ? 'group-hover:hidden' : ''} {getProjectStatusColor(project.id ?? '')}"
								></span>
							</div>
						{/if}

						<div class="flex-1 flex items-center justify-between gap-2 min-w-0">
							<div class="flex-1 min-w-0">
								<span class="block overflow-hidden text-ellipsis whitespace-nowrap">{project.name}</span>
								{#if project.missing}
									<span class="block text-3xs text-amber-600 dark:text-amber-400 overflow-hidden text-ellipsis whitespace-nowrap leading-tight">Folder not found</span>
								{:else}
									<span class="block text-3xs text-slate-400 dark:text-slate-500 overflow-hidden text-ellipsis whitespace-nowrap font-mono leading-tight">{project.path}</span>
								{/if}
							</div>
							<div class="flex items-center gap-1 shrink-0">
								<!-- Fixed-size pin slot keeps the ⋮ button position stable. -->
								<span class="flex h-3.5 w-3.5 items-center justify-center shrink-0" aria-hidden="true">
									{#if isProjectPinned(project.id)}
										<Icon name="lucide:pin" class="w-3.5 h-3.5 text-violet-500" />
									{/if}
								</span>
								{#if !selectionActive}
									<button
										type="button"
										class="flex items-center justify-center w-7 h-7 bg-transparent border-none rounded-md text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 shrink-0"
										onclick={(e) => openProjectContextMenu(project, e)}
										aria-label="Project actions"
										title="Project actions"
									>
										<Icon name="lucide:ellipsis-vertical" class="w-4 h-4" />
									</button>
								{/if}
							</div>
						</div>
					</div>
				{/snippet}

				<div class="flex-1 overflow-y-auto flex flex-col" bind:this={expandedListEl}>
					{#if filteredProjects().length === 0 && (!hasUserGroups || searching)}
						<div
							class="flex flex-col items-center gap-3 py-8 px-4 text-slate-600 dark:text-slate-500 text-sm text-center"
						>
							<Icon name="lucide:folder-plus" class="w-8 h-8 opacity-40" />
							<span>No projects yet</span>
							<button
								type="button"
								class="py-2 px-4 bg-violet-500/10 dark:bg-violet-500/15 border border-violet-500/20 dark:border-violet-500/30 rounded-lg text-violet-600 text-xs font-medium cursor-pointer transition-all duration-150 hover:bg-violet-500/20 dark:hover:bg-violet-500/25"
								onclick={openNewProjectDialog}
							>
								Add your first project
							</button>
						</div>
					{:else}
						{#each sections as section (section.group.id)}
							{#if sectionHasHeader(section)}
								<ProjectGroupHeader
									group={section.group}
									count={section.projects.length}
									forceOpen={searching}
									dropEnabled={dragging}
									onDrop={handleGroupHeaderDrop}
								/>
							{/if}
							{#each sectionRows(section) as project (project.id)}
								<!-- shrink-0: the slide sets overflow:hidden, which lets an
								     overflowing flex column squash the row to 0 at once. -->
								<div class="shrink-0" transition:slide={{ duration: groupRowDuration() }}>
									{@render projectRow(project)}
								</div>
							{/each}
							{#if section.projects.length === 0 && !section.group.collapsed && !dragging}
								<p
									class="shrink-0 py-1.5 pl-6 pr-2 text-3xs text-slate-400 dark:text-slate-500"
									transition:slide={{ duration: groupRowDuration() }}
								>
									Drag a project here, or use “Move to group…” from its menu.
								</p>
							{/if}
						{/each}
					{/if}
				</div>
			</div>

			<!-- Footer Actions -->
			<footer class="flex flex-col p-3 border-t border-slate-200 dark:border-slate-800" in:fade={{ duration: 150 }}>
				<WorktreeSwitcher />
				<ToolsMenu
					onRemoteAccess={openRemoteAccessDialog}
					onPublicTunnel={openTunnelDialog}
					onDbClient={openDbClientDialog}
					onSshClient={openSshClientDialog}
					onPorts={openPortsDialog}
					onContainers={openContainersDialog}
					onMemory={openMemoryDialog}
					onNotes={openNotesDialog}
					onDeployments={() => openDeploymentsDialog()}
				/>
				<QuickSearchButton />
				<SettingButton onClick={() => openSettingsModal()} />
				<ViewMenu />
			</footer>
		{:else}
			<!-- Collapsed State: Icon Buttons -->
			<div class="flex flex-col items-center pt-4 px-2 shrink-0">
				<button
					type="button"
					class="flex items-center justify-center w-9 h-9 bg-transparent border-none rounded-lg text-slate-500 cursor-pointer transition-all duration-150 relative hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100"
					onclick={openNewProjectDialog}
					title="Add Project"
				>
					<Icon name="lucide:folder-plus" class="w-5 h-5" />
				</button>

				<div class="w-6 h-px bg-violet-500/10 my-1"></div>
			</div>

			<!-- Spacing is padding on each row, not `gap`: the slide animates padding,
			     while a gap would snap in or out when the row is added or removed. -->
			<div class="flex-1 flex flex-col items-center px-2 pb-4 min-h-0 overflow-y-auto" bind:this={collapsedListEl}>
				<HomeProjectEntry collapsed onSelect={selectProject} />
				<!-- Same pinned-first order and groups as the expanded list: width never reorders. -->
				{#snippet collapsedProject(project: Project)}
				<button
					type="button"
					data-project-id={project.id}
					class="flex items-center justify-center w-9 h-9 shrink-0 border-none rounded-lg cursor-pointer transition-all duration-150 relative font-semibold text-sm
						{draggedProjectId === project.id ? 'opacity-50' : ''}
						{dragOverProjectId === project.id ? 'ring-1 ring-inset ring-violet-400/60' : ''}
						{currentProjectId === project.id
						? 'bg-violet-500/10 dark:bg-violet-500/20 text-violet-700 dark:text-violet-300'
						: 'bg-slate-200/50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-400 hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100'}"
					draggable={canReorderProjects()}
					ondragstart={(event) => handleProjectDragStart(event, project.id)}
					ondragover={(event) => handleProjectDragOver(event, project.id)}
					ondragleave={() => handleProjectDragLeave(project.id)}
					ondrop={(event) => handleProjectDrop(event, project.id)}
					ondragend={handleProjectDragEnd}
					onclick={() => selectProject(project)}
					oncontextmenu={(event) => openProjectContextMenu(project, event)}
					onmouseenter={(e) => showProjectTooltip(project, e)}
					onmouseleave={hideProjectTooltip}
				>
					<span>{getProjectInitials(project.name)}</span>
					<span
						class="absolute bottom-1 right-1 w-2.5 h-2.5 rounded-full border-2 border-slate-50 dark:border-slate-900/95 {getProjectStatusColor(project.id ?? '')}"
					></span>
				</button>
				{/snippet}
				{#each collapsedSections as section (section.group.id)}
					{#if sectionHasHeader(section)}
						{@const group = section.group}
						<button
							type="button"
							class="flex items-center justify-center gap-0.5 w-9 shrink-0 mt-3 pt-1.5 border-t border-slate-200 dark:border-slate-700 bg-transparent text-3xs font-semibold tracking-wide cursor-pointer transition-colors text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-200"
							onclick={() => toggleProjectGroupCollapsed(group.id)}
							title="{group.name} ({section.projects.length}) — {group.collapsed ? 'expand' : 'collapse'}"
							aria-label="{group.collapsed ? 'Expand' : 'Collapse'} group {group.name}"
							aria-expanded={!group.collapsed}
						>
							<Icon
								name="lucide:chevron-right"
								class="w-2.5 h-2.5 shrink-0 transition-transform duration-200 {group.collapsed ? '' : 'rotate-90'}"
							/>
							{#if group.id === ARCHIVED_ID}
								<Icon name="lucide:archive" class="w-3 h-3 shrink-0" />
							{:else if group.id === UNGROUPED_ID}
								<Icon name="lucide:folder-minus" class="w-3 h-3 shrink-0" />
							{:else}
								<span>{groupInitials(group.name)}</span>
							{/if}
						</button>
					{/if}
					{#each sectionRows(section) as project (project.id)}
						<div class="shrink-0 pt-2" transition:slide={{ duration: groupRowDuration() }}>
							{@render collapsedProject(project)}
						</div>
					{/each}
				{/each}
			</div>

			<footer class="flex flex-col gap-2 py-3 px-2 border-t border-slate-200 dark:border-slate-800">
				<WorktreeSwitcher collapsed={true} />
				<ToolsMenu
					collapsed={true}
					onRemoteAccess={openRemoteAccessDialog}
					onPublicTunnel={openTunnelDialog}
					onDbClient={openDbClientDialog}
					onSshClient={openSshClientDialog}
					onPorts={openPortsDialog}
					onContainers={openContainersDialog}
					onMemory={openMemoryDialog}
					onNotes={openNotesDialog}
					onDeployments={() => openDeploymentsDialog()}
				/>
				<QuickSearchButton collapsed={true} />
				<SettingButton collapsed={true} onClick={() => openSettingsModal()} />
				<ViewMenu collapsed={true} />
			</footer>
		{/if}
	</nav>
</aside>

<!-- Collapsed project tooltip (fixed position to avoid overflow clipping) -->
{#if hoveredProject}
	<div
		class="fixed z-50 pointer-events-none flex flex-col py-1.5 px-2.5 rounded-lg bg-white dark:bg-slate-700 border border-slate-200 dark:border-slate-600 shadow-lg whitespace-nowrap"
		style="left: {tooltipX}px; top: {tooltipY}px; transform: translateY(-50%);"
	>
		<span class="text-xs font-semibold text-slate-900 dark:text-slate-100">{hoveredProject.name}</span>
		{#if hoveredProject.missing}
			<span class="text-3xs text-amber-600 dark:text-amber-400">Folder not found</span>
		{:else}
			<span class="text-3xs font-mono text-slate-500 dark:text-slate-400">{hoveredProject.path}</span>
		{/if}
	</div>
{/if}

<!-- Folder Browser (includes its own Modal) -->
<FolderBrowser
	bind:isOpen={quickPanelsState.newProjectOpen}
	onClose={closeNewProjectDialog}
	onSelect={createProjectFromFolder}
/>

<!-- Delete Confirmation Dialog -->
<Dialog
	bind:isOpen={showDeleteDialog}
	onClose={closeDeleteDialog}
	type="warning"
	title="Remove Project"
	showCancel={false}
>
	{#snippet children()}
		<div class="flex items-start space-x-4">
			<div class="bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-700/50 rounded-xl p-3 border">
				<Icon name="lucide:triangle-alert" class="w-6 h-6 text-amber-600 dark:text-amber-400" />
			</div>
			<div class="flex-1">
				<h3 class="text-lg font-semibold text-slate-900 dark:text-slate-100">Remove Project</h3>
				<p class="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
					How would you like to remove <strong>"{projectToDelete?.name}"</strong>?
				</p>
			</div>
		</div>
		<div class="flex flex-col gap-2 pt-2">
			<button
				onclick={() => confirmDeleteProject('remove')}
				disabled={deletingProject}
				class="w-full flex items-center gap-3 p-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-all duration-200 text-left disabled:opacity-50"
			>
				<Icon name="lucide:eye-off" class="w-5 h-5 text-slate-500 shrink-0" />
				<div class="flex-1 min-w-0">
					<p class="text-sm font-semibold text-slate-900 dark:text-slate-100">Remove from list</p>
					<p class="text-xs text-slate-500 dark:text-slate-400">Sessions will be restored when you re-add this project.</p>
				</div>
			</button>
			<button
				onclick={() => confirmDeleteProject('full')}
				disabled={deletingProject}
				class="w-full flex items-center gap-3 p-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-all duration-200 text-left disabled:opacity-50"
			>
				<Icon name="lucide:trash-2" class="w-5 h-5 text-slate-500 shrink-0" />
				<div class="flex-1 min-w-0">
					<p class="text-sm font-semibold text-slate-900 dark:text-slate-100">Delete with all data</p>
					<p class="text-xs text-slate-500 dark:text-slate-400">Delete all sessions, snapshots, and related data.</p>
				</div>
			</button>
			<button
				onclick={closeDeleteDialog}
				class="w-full py-2 text-sm font-semibold text-slate-600 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
			>
				Cancel
			</button>
			<p class="text-xs text-slate-400 dark:text-slate-500 text-center">Your project folder on disk will not be affected.</p>
		</div>
	{/snippet}
</Dialog>

<!-- Bulk Delete Confirmation Dialog (single dialog for all selected projects) -->
<Dialog
	bind:isOpen={showBulkDeleteDialog}
	onClose={closeBulkDeleteDialog}
	type="warning"
	title="Delete Projects"
	showCancel={false}
>
	{#snippet children()}
		<div class="flex items-start space-x-4">
			<div class="bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-700/50 rounded-xl p-3 border">
				<Icon name="lucide:trash-2" class="w-6 h-6 text-red-600 dark:text-red-400" />
			</div>
			<div class="flex-1">
				<h3 class="text-lg font-semibold text-slate-900 dark:text-slate-100">Delete {selectionCount} project{selectionCount === 1 ? '' : 's'}?</h3>
				<p class="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
					This will delete all sessions, snapshots, and related data for:
				</p>
				<ul class="mt-2 max-h-32 overflow-y-auto text-sm text-slate-700 dark:text-slate-300 list-disc list-inside">
					{#each bulkDeleteProjects.slice(0, 5) as p (p.id)}
						<li class="truncate">"{p.name}"</li>
					{/each}
					{#if bulkDeleteProjects.length > 5}
						<li class="text-slate-500">and {bulkDeleteProjects.length - 5} more…</li>
					{/if}
				</ul>
			</div>
		</div>
		<div class="flex flex-col gap-2 pt-2">
			<button
				onclick={confirmBulkDelete}
				disabled={bulkDeleting}
				class="w-full py-2 text-sm font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors disabled:opacity-50"
			>
				{bulkDeleting ? 'Deleting…' : `Delete ${selectionCount} project${selectionCount === 1 ? '' : 's'}`}
			</button>
			<button
				onclick={closeBulkDeleteDialog}
				disabled={bulkDeleting}
				class="w-full py-2 text-sm font-semibold text-slate-600 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
			>
				Cancel
			</button>
			<p class="text-xs text-slate-400 dark:text-slate-500 text-center">Your project folders on disk will not be affected.</p>
		</div>
	{/snippet}
</Dialog>

<!-- Remote Access Modal -->
<RemoteAccessPanel bind:isOpen={quickPanelsState.remoteAccessOpen} onClose={closeRemoteAccessDialog} />

<!-- Tunnel Modal -->
<TunnelModal bind:isOpen={quickPanelsState.tunnelOpen} onClose={closeTunnelDialog} />

<!-- DB Client Modal -->
<DbClientModal bind:isOpen={quickPanelsState.dbClientOpen} onClose={closeDbClientDialog} />
<SshClientModal bind:isOpen={quickPanelsState.sshClientOpen} onClose={closeSshClientDialog} />
<PortsModal bind:isOpen={quickPanelsState.portsOpen} onClose={closePortsDialog} />
<ContainersModal bind:isOpen={quickPanelsState.containersOpen} onClose={closeContainersDialog} />
<MemoryModal bind:isOpen={quickPanelsState.memoryOpen} onClose={closeMemoryDialog} />
<NotesModal bind:isOpen={quickPanelsState.notesOpen} onClose={closeNotesDialog} />
<DeploymentsModal
	bind:isOpen={quickPanelsState.deploymentsOpen}
	onClose={closeDeploymentsDialog}
/>

<!-- Project Context Menu -->
{#if contextMenuProject}
	<ContextMenu
		items={contextMenuItems}
		x={contextMenuX}
		y={contextMenuY}
		onSelect={handleContextMenuSelect}
		onClose={closeProjectContextMenu}
	/>
{/if}

<ProjectInfoModal
	bind:isOpen={showProjectInfo}
	onClose={closeProjectInfo}
	project={projectInfoProject}
	onRename={(project) => {
		showProjectInfo = false;
		openRenameProject(project);
	}}
/>

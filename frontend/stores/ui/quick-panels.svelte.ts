/**
 * Quick Panels Store
 * SSOT for the open/closed state of top-level panels that can be triggered
 * from more than one entry point (sidebar footer buttons, Command Palette).
 * Data/logic for each panel still lives in its own feature store — this only
 * tracks whether the modal is visible.
 */

interface QuickPanelsState {
	/** The project list of a compact screen; a wide one has the sidebar. */
	projectsOpen: boolean;
	newProjectOpen: boolean;
	/** The sidebar group the new project goes into; null leaves it ungrouped. */
	newProjectGroupId: string | null;
	remoteAccessOpen: boolean;
	tunnelOpen: boolean;
	dbClientOpen: boolean;
	sshClientOpen: boolean;
	portsOpen: boolean;
	containersOpen: boolean;
	memoryOpen: boolean;
	notesOpen: boolean;
	deploymentsOpen: boolean;
}

export const quickPanelsState = $state<QuickPanelsState>({
	projectsOpen: false,
	newProjectOpen: false,
	newProjectGroupId: null,
	remoteAccessOpen: false,
	tunnelOpen: false,
	dbClientOpen: false,
	sshClientOpen: false,
	portsOpen: false,
	containersOpen: false,
	memoryOpen: false,
	notesOpen: false,
	deploymentsOpen: false
});

export function openProjectsSheet() {
	quickPanelsState.projectsOpen = true;
}

export function closeProjectsSheet() {
	quickPanelsState.projectsOpen = false;
}

export function openNewProjectDialog() {
	quickPanelsState.newProjectGroupId = null;
	quickPanelsState.newProjectOpen = true;
}

/** Same dialog, with the picked folder going into a group. */
export function openNewProjectDialogForGroup(groupId: string) {
	quickPanelsState.newProjectGroupId = groupId;
	quickPanelsState.newProjectOpen = true;
}

export function closeNewProjectDialog() {
	quickPanelsState.newProjectOpen = false;
	quickPanelsState.newProjectGroupId = null;
}

export function openRemoteAccessDialog() {
	quickPanelsState.remoteAccessOpen = true;
}

export function closeRemoteAccessDialog() {
	quickPanelsState.remoteAccessOpen = false;
}

export function openTunnelDialog() {
	quickPanelsState.tunnelOpen = true;
}

export function closeTunnelDialog() {
	quickPanelsState.tunnelOpen = false;
}

export function openDbClientDialog() {
	quickPanelsState.dbClientOpen = true;
}

export function closeDbClientDialog() {
	quickPanelsState.dbClientOpen = false;
}

export function openSshClientDialog() {
	quickPanelsState.sshClientOpen = true;
}

export function closeSshClientDialog() {
	quickPanelsState.sshClientOpen = false;
}

export function openPortsDialog() {
	quickPanelsState.portsOpen = true;
}

export function closePortsDialog() {
	quickPanelsState.portsOpen = false;
}

export function openContainersDialog() {
	quickPanelsState.containersOpen = true;
}

export function closeContainersDialog() {
	quickPanelsState.containersOpen = false;
}

export function openMemoryDialog() {
	quickPanelsState.memoryOpen = true;
}

export function closeMemoryDialog() {
	quickPanelsState.memoryOpen = false;
}

export function openNotesDialog() {
	quickPanelsState.notesOpen = true;
}

export function closeNotesDialog() {
	quickPanelsState.notesOpen = false;
}

export function openDeploymentsDialog() {
	quickPanelsState.deploymentsOpen = true;
}

export function closeDeploymentsDialog() {
	quickPanelsState.deploymentsOpen = false;
}

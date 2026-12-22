/**
 * Opening a project to do something in it — start a chat, use its terminal.
 * Works for any project in the list: one that is not open is switched to first.
 */

import { appState } from '$frontend/stores/core/app.svelte';
import { projectState, setCurrentProject } from '$frontend/stores/core/projects.svelte';
import {
	clearMessages,
	createNewChatSession,
	sessionState,
	setCurrentSession
} from '$frontend/stores/core/sessions.svelte';
import { showError } from '$frontend/stores/ui/notification.svelte';
import { openPanel } from '$frontend/stores/ui/workspace.svelte';
import { chatService } from '$frontend/services/chat/chat.service';
import type { Project } from '$shared/types/database/schema';
import { debug } from '$shared/utils/logger';

/** Start a fresh chat in the open project. The previous one keeps running in the background. */
export async function startNewChat(projectId: string): Promise<void> {
	if (appState.isLoading) chatService.resetForSessionSwitch();

	// The old session keeps its draft: the composer saves it on the switch and
	// restores it if the user comes back.
	clearMessages();

	const session = await createNewChatSession(projectId);
	if (session) await setCurrentSession(session);
	else showError('Failed to Create Session', 'Could not create a new chat session', 5000);
}

/** Whether `project` ended up open: false when the user picked another one meanwhile. */
async function switchTo(project: Project): Promise<boolean> {
	if (projectState.currentProject?.id !== project.id) await setCurrentProject(project);
	return projectState.currentProject?.id === project.id && !appState.isSwitching;
}

/** The chat a switch landed on was never used, so it already is a new chat. */
function isBlankChatOpen(projectId: string): boolean {
	const session = sessionState.currentSession;
	return (
		session?.project_id === projectId &&
		sessionState.messagesSessionId === session.id &&
		sessionState.messages.length === 0 &&
		!sessionState.hasMessageHistory
	);
}

export async function newChatIn(project: Project): Promise<void> {
	try {
		const wasOpen = projectState.currentProject?.id === project.id;
		if (!(await switchTo(project))) return;
		openPanel('chat');
		if (wasOpen || !isBlankChatOpen(project.id)) await startNewChat(project.id);
	} catch (error) {
		debug.error('project', 'Failed to start a chat in project:', error);
		showError('Could Not Start Chat', `"${project.name}" could not be opened`);
	}
}

export async function openTerminalIn(project: Project): Promise<void> {
	try {
		if (await switchTo(project)) openPanel('terminal');
	} catch (error) {
		debug.error('project', 'Failed to open terminal in project:', error);
		showError('Could Not Open Terminal', `"${project.name}" could not be opened`);
	}
}

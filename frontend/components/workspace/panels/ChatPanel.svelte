<script lang="ts">
	import { startNewChat as openNewChat } from '$frontend/services/project/project-actions';
	import { sessionState, loadMessagesForSession } from '$frontend/stores/core/sessions.svelte';
	import { resumeRestoreUndo } from '$frontend/services/snapshot/restore-flow';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { appState } from '$frontend/stores/core/app.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { onMount, untrack } from 'svelte';
	import { fade } from 'svelte/transition';
	import ChatMessages from '$frontend/components/chat/message/ChatMessages.svelte';
	import ChatInput from '$frontend/components/chat/input/ChatInput.svelte';
	import TaskProgress from '$frontend/components/chat/widgets/TaskProgress.svelte';
	import ChatSearchBar from '$frontend/components/chat/widgets/ChatSearchBar.svelte';
	import { chatSearch, openChatSearch } from '$frontend/stores/ui/chat-search.svelte';
	import { isFindKeyCombo } from '$frontend/utils/platform';
	import TimelineModal from '$frontend/components/checkpoint/TimelineModal.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Button from '$frontend/components/common/display/Button.svelte';
	import { debug } from '$shared/utils/logger';
	import { isHomeProject } from '$shared/utils/home-project';
	import { openNewProjectDialog } from '$frontend/stores/ui/quick-panels.svelte';
	import { openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
	import HomeMark from '$frontend/components/workspace/HomeMark.svelte';
	import ws from '$frontend/utils/ws';
	import { cancelEdit, editModeState } from '$frontend/stores/ui/edit-mode.svelte';
	import DragDropOverlay from '$frontend/components/chat/input/components/DragDropOverlay.svelte';
	import { provideChatDropZone } from '$frontend/components/chat/input/composables/use-chat-drop-zone.svelte';

	// Props
	interface Props {
		showMobileHeader?: boolean;
	}

	const { showMobileHeader = false }: Props = $props();

	// Files dropped anywhere on the panel go to the composer on screen.
	const dropZone = provideChatDropZone();

	// Welcome state - don't show during restoration or when session has history (restored to initial)
	const isWelcomeState = $derived(
		sessionState.messages.length === 0 &&
		!appState.isRestoring &&
		!sessionState.hasMessageHistory
	);

	// Check if we should show input (not during restoration)
	const showInput = $derived(!appState.isRestoring);

	// Project-aware state
	const hasActiveProject = $derived(projectState.currentProject !== null);
	const isHome = $derived(isHomeProject(projectState.currentProject));

	// Scroll container
	const scrollContainer: HTMLElement | undefined = $state();

	// Checkpoints modal state
	let showCheckpoints = $state(false);

	function openCheckpoints() {
		showCheckpoints = true;
	}

	function closeCheckpoints() {
		showCheckpoints = false;
	}

	// Extract text from message content
	function extractMessageText(message: any): string {
		if (!('message' in message) || !message.message?.content) {
			return '';
		}
		const content = message.message.content;

		if (typeof content === 'string') {
			return content;
		} else if (Array.isArray(content)) {
			// Find text content in array
			for (const item of content) {
				if (typeof item === 'string') {
					return item;
				} else if (typeof item === 'object' && item !== null) {
					if ('text' in item && typeof (item as any).text === 'string') {
						return (item as any).text;
					}
				}
			}
		}
		return '';
	}

	// Process timeline messages with all necessary data
	const timelineMessages = $derived(
		sessionState.messages
			.filter(m => {
				if (m.type !== 'user') return false;
				const text = extractMessageText(m);
				return text.length > 0;
			})
			.map(msg => ({
				id: 'id' in msg ? msg.id : undefined,
				timestamp: msg.createdAt || '',
				date: msg.createdAt ? new Date(msg.createdAt).toLocaleDateString() : 'Unknown',
				time: msg.createdAt ? new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Unknown',
				text: extractMessageText(msg)
			}))
	);

	// Handle restore from timeline
	async function handleTimelineRestore(messageId: string | undefined, messageTimestamp: string) {
		if (!messageId) {
			addNotification({
				type: 'error',
				title: 'Could not restore',
				message: 'Message ID not found',
				duration: 3000
			});
			return;
		}

		try {
			// Send restore request via WebSocket HTTP
			await ws.http('snapshot:restore', {
				messageId: messageId,
				sessionId: sessionState.currentSession?.id || ''
			});

			// Close modal
			showCheckpoints = false;

			// Reload messages from database to update UI
			if (sessionState.currentSession?.id) {
				await loadMessagesForSession(sessionState.currentSession.id);
			}

			addNotification({
				type: 'success',
				title: 'Restored',
				message: `Successfully restored to checkpoint at ${new Date(messageTimestamp).toLocaleTimeString()}`,
				duration: 5000
			});
		} catch (error) {
			debug.error('chat', 'Restore error:', error);
			addNotification({
				type: 'error',
				title: 'Could not restore',
				message: error instanceof Error ? error.message : undefined,
				duration: 5000
			});
		}
	}

	async function startNewChat() {
		if (!hasActiveProject || !projectState.currentProject) {
			addNotification({
				type: 'warning',
				title: 'No project open',
				message: 'Please select a project first',
				duration: 3000
			});
			return;
		}

		// Clear edit mode if active
		if (editModeState.isEditing) {
			cancelEdit();
		}

		await openNewChat(projectState.currentProject.id);
	}

	// A restore made before a reload can still be taken back.
	$effect(() => {
		const sessionId = sessionState.messagesSessionId;
		if (sessionId) untrack(() => void resumeRestoreUndo(sessionId));
	});

	// Check for active stream on mount only if needed
	onMount(async () => {
		debug.log('chat', 'Component mounted');
		// WebSocket reconnection is handled automatically by ws client
	});

	// Only while the chat has the focus: elsewhere the key belongs to the code
	// editor or to the browser's own search.
	function handleFindKey(event: KeyboardEvent) {
		if (!isFindKeyCombo(event) || isWelcomeState || !sessionState.currentSession) return;
		event.preventDefault();
		event.stopPropagation();
		openChatSearch();
	}

	// Export actions for DesktopPanel header
	export const panelActions = {
		checkpoints: openCheckpoints,
		newChat: startNewChat,
		hasMessages: () => sessionState.messages.length > 0
	};
</script>

<!-- tabindex: a click on a message gives the panel the focus, so the find key
     works from there and not only from the message box. -->
<div
	class="relative h-full flex flex-col bg-transparent outline-none"
	role="region"
	aria-label="Chat"
	tabindex="-1"
	onkeydowncapture={handleFindKey}
	data-chat-panel
	ondragenter={dropZone.ondragenter}
	ondragover={dropZone.ondragover}
	ondragleave={dropZone.ondragleave}
	ondrop={dropZone.ondrop}
>
	<DragDropOverlay isDragging={dropZone.isDragging} />
	{#if !hasActiveProject}
		<div
			class="flex-1 flex flex-col items-center justify-center gap-3 text-slate-600 dark:text-slate-500 text-sm"
		>
			<Icon name="lucide:bot" class="w-10 h-10 opacity-30" />
			<span>No project selected</span>
		</div>
	{:else}
		<div class="flex-1 flex flex-col overflow-hidden {showMobileHeader ? '' : '-m-3'}">
			{#if isWelcomeState && !appState.isRestoring}
				<!-- Welcome state with modern design -->
				<div class="flex-1 overflow-y-auto overflow-x-hidden">
					<div class="min-h-full flex items-center justify-center p-4">
						<div class="w-full max-w-4xl space-y-6 md:space-y-8 lg:space-y-10">
							{#if isHome}
								<!--
									Home greets differently on purpose: a chat here is about
									everything rather than one repository, and the way into a
									repository is one click away.
								-->
								<div class="text-center space-y-4 md:space-y-5 px-6">
									<HomeMark class="mx-auto w-16 h-16 rounded-2xl shadow-lg! shadow-violet-500/25!" />
									<div class="space-y-2 md:space-y-3">
										<h1 class="text-3xl md:text-4xl font-semibold text-slate-900 dark:text-slate-100">Home</h1>
										<p class="md:text-lg text-slate-600 dark:text-slate-400 max-w-xl mx-auto">
											Ask anything, plan across projects, or start something new. No project needed.
										</p>
									</div>
									<div class="flex flex-wrap items-center justify-center gap-2 text-sm">
										<button
											type="button"
											class="inline-flex items-center gap-1.5 py-2 px-3.5 rounded-lg border border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-300 font-medium cursor-pointer transition-colors hover:bg-violet-500/20"
											onclick={openNewProjectDialog}
										>
											<Icon name="lucide:folder-plus" class="w-4 h-4" />
											<span>Add a project</span>
										</button>
										<button
											type="button"
											class="inline-flex items-center gap-1.5 py-2 px-3.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-medium cursor-pointer transition-colors hover:bg-slate-100 dark:hover:bg-slate-800"
											onclick={() => openSettingsModal('chat-apps')}
										>
											<Icon name="lucide:send" class="w-4 h-4" />
											<span>Chat from Telegram</span>
										</button>
									</div>
								</div>
							{:else}
								<!-- Modern hero section -->
								<div class="text-center space-y-3 md:space-y-4 px-6">
									<div class="space-y-3 md:space-y-4">
										<h1 class="text-3xl md:text-4xl font-semibold text-slate-900 dark:text-slate-100">
											Build apps & websites with AI
										</h1>
										<p class="md:text-lg text-slate-600 dark:text-slate-400 max-w-2xl mx-auto">
											Describe your idea. Get production-ready code.
										</p>
									</div>
								</div>
							{/if}

							<!-- Input area integrated in welcome state -->
							{#if showInput}
								<div class="w-full px-4 space-y-4" in:fade={{ duration: 200, delay: 100 }}>
									<ChatInput />
								</div>
							{/if}
						</div>
					</div>
				</div>
			{:else}
				<!-- Enhanced chat interface: Task Progress docked above chat -->
				<div class="flex-1 flex flex-col overflow-hidden">
					{#if sessionState.currentSession}
						<TaskProgress />
					{/if}
					{#if chatSearch.isOpen}
						<ChatSearchBar />
					{/if}
					<div class="flex-1 flex justify-center overflow-hidden">
						<div class="w-full flex flex-col overflow-hidden">
							<div class="wrap-anywhere flex-1 overflow-y-auto overflow-x-hidden">
								<ChatMessages {scrollContainer} />
							</div>
						</div>
					</div>
				</div>

				<!-- Input area with SDK integration -->
				{#if showInput}
					<div
						class="sticky bottom-0 flex-shrink-0 bg-gradient-to-t from-slate-50 via-slate-50 dark:from-slate-900 dark:via-slate-900 to-transparent"
						in:fade={{ duration: 200, delay: 100 }}
					>
						<div class="flex justify-center">
							<div class="w-full max-w-5xl px-4 pb-4 pt-2">
								<ChatInput />
							</div>
						</div>
					</div>
				{/if}
			{/if}
		</div>

		<!-- Checkpoint Modal -->
		<TimelineModal
			bind:isOpen={showCheckpoints}
			onClose={closeCheckpoints}
		/>
	{/if}
</div>

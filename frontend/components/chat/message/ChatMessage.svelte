<!--
  Message Bubble for SDK Messages

  Features:
  - Modern AI design with solid backgrounds
  - Message formatting
  - SDK-specific message types
  - Better accessibility
  - Responsive design
-->

<script lang="ts">
	import type { FrontendMessage } from '$frontend/stores/core/sessions.svelte';
	import type { ToolUseBlock } from '$shared/types/unified';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import type { IconName } from '$shared/types/ui/icons';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { appState } from '$frontend/stores/core/app.svelte';
	import { sessionState, loadMessagesForSession } from '$frontend/stores/core/sessions.svelte';
	import { isUnconfirmedMessage } from '$frontend/utils/unconfirmed-messages';
	import { setInputText } from '$frontend/stores/ui/chat-input.svelte';
	import { startEdit, shouldDimMessage, type EditAttachment } from '$frontend/stores/ui/edit-mode.svelte';
	import { debug } from '$shared/utils/logger';
	import { rewriteMentions } from '$shared/utils/attachment-mentions';
	import { CONTEXT_MEDIA_TYPE, isReferenceKind, referenceDocument, textToBase64 } from '$shared/utils/context-document';
	import { captureToChat } from '$frontend/services/chat/mentions';
	import ws from '$frontend/utils/ws';
	import MessageBubbleClassic from './variants/classic/MessageBubble.svelte';
	import MessageBubbleCompact from './variants/compact/MessageBubble.svelte';
	import { settings } from '$frontend/stores/features/settings.svelte';
	import DebugModal from '../modal/DebugModal.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import ConflictResolutionModal from '$frontend/components/checkpoint/ConflictResolutionModal.svelte';
	import { combineToolStatuses, getToolStatus, type ToolStatus } from '$frontend/utils/chat/tool-status';
	import { snapshotService } from '$frontend/services/snapshot/snapshot.service';
	import type { RestoreConflict, ConflictResolution } from '$frontend/services/snapshot/snapshot.service';

	const {
		message,
		isLastUserMessage = false,
		railConnectUp = false,
		railConnectDown = false
	}: {
		message: FrontendMessage;
		isLastUserMessage?: boolean;
		railConnectUp?: boolean;
		railConnectDown?: boolean;
	} = $props();

	// Modal states
	let showDebugPopup = $state(false);
	let showRestoreConfirm = $state(false);

	// Conflict resolution state
	let showConflictModal = $state(false);
	let conflictList = $state<RestoreConflict[]>([]);
	let processingRestore = $state(false);

	// Format timestamp
	const formatTime = (timestamp?: string) => {
		if (!timestamp) return 'Unknown';
		const date = new Date(timestamp);
		return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	};

	// Get timestamp
	const messageTimestamp = $derived(message.createdAt || new Date().toISOString());

	// Get message ID
	const messageId = $derived('messageId' in message ? message.messageId : undefined);

	// Check if this message should be dimmed in edit mode
	const shouldBeDimmed = $derived(shouldDimMessage(messageId));

	const roleCategory = $derived.by(() => {
		// Compact boundary messages
		if (message.type === 'compact_boundary') {
			return 'compact';
		}
		// Reasoning messages
		if (message.type === 'reasoning') {
			return 'reasoning';
		}
		// Streaming placeholder — displayed as reasoning if the backend flagged it
		// as a thinking block, otherwise as regular assistant text.
		if (message.type === 'stream_event') {
			return message.reasoning ? 'reasoning' : 'assistant';
		}
		if (message.type === 'assistant' && 'content' in message) {
			const hasToolUse = message.content.some((c) => c.type === 'tool_use');
			if (hasToolUse) return 'agent';
		}
		if (message.type === 'user' && 'content' in message) {
			const hasToolResult = message.content.some((c) => c.type === 'tool_result');
			if (hasToolResult) return 'agent';
			// Engine-generated "user" messages (e.g. Codex inline error notices,
			// an unconsumed Skill prompt expansion) are never something the human
			// typed. Render them like a tool/system notice, not a user bubble —
			// otherwise the UI misattributes them to the user.
			if ('synthetic' in message && (message as any).synthetic === true) return 'agent';
		}
		return message.type;
	});


	// Whether this message participates in the compact timeline rail.
	// Mirrors isRailRole() in ChatMessages so per-message rendering and the
	// neighbour connection flags stay in sync (excludes empty user+toolResult rows).
	const isRailMessage = $derived(
		roleCategory === 'reasoning' || (roleCategory === 'agent' && message.type === 'assistant')
	);

	// Copy message content to clipboard (content text only, not full JSON)
	function copyToClipboard() {
		let content = '';

		if (message.type === 'user' && 'content' in message) {
			const textParts: string[] = [];
			for (const item of message.content) {
				if (item.type === 'text' && 'text' in item) {
					textParts.push((item as any).text);
				}
			}
			content = textParts.join('\n\n');
		} else if (message.type === 'assistant' && 'content' in message) {
			const textParts: string[] = [];
			for (const item of message.content) {
				if (item.type === 'text' && 'text' in item) {
					textParts.push((item as any).text);
				}
			}
			content = textParts.join('\n\n');
		} else if (message.type === 'reasoning' && 'text' in message) {
			content = message.text || '';
		} else if (message.type === 'stream_event') {
			content = message.text || '';
		}

		navigator.clipboard.writeText(content || '');
	}

	// Handle copy file content button clicks
	function handleCopyFileContent(event: Event) {
		const button = event.target as HTMLButtonElement;
		const content = button.getAttribute('data-content');
		if (content) {
			const decodedContent = content
				.replace(/\\n/g, '\n')
				.replace(/&amp;/g, '&')
				.replace(/&lt;/g, '<')
				.replace(/&gt;/g, '>')
				.replace(/&quot;/g, '"')
				.replace(/&#39;/g, "'");

			navigator.clipboard.writeText(decodedContent);
			button.textContent = 'Copied!';

			setTimeout(() => {
				button.textContent = 'Copy';
			}, 2000);
		}
	}

	// One status for the message's tool calls — the same per-call rule the
	// compact timeline shows on each node.
	const agentStatus = $derived.by((): ToolStatus | null => {
		if (roleCategory !== 'agent') return null;
		if (message.type !== 'assistant' || !('content' in message)) return null;
		const live = {
			isLoading: appState.isLoading,
			isWaitingInput: appState.isWaitingInput,
			messages: sessionState.messages
		};
		return combineToolStatuses(
			message.content.filter((c): c is ToolUseBlock => c.type === 'tool_use').map((tool) => getToolStatus(tool, live))
		);
	});

	// While the calls run, the header counts up from when they were made.
	let now = $state(Date.now());
	$effect(() => {
		if (agentStatus !== 'processing') return;
		now = Date.now();
		const timer = setInterval(() => { now = Date.now(); }, 1000);
		return () => clearInterval(timer);
	});

	// How long the message's calls took: they run side by side, so the longest.
	// A call still running counts as long as it has run so far; otherwise the
	// time is unknown until every call has answered.
	const agentDurationMs = $derived.by((): number | undefined => {
		if (roleCategory !== 'agent' || message.type !== 'assistant' || !('content' in message)) return undefined;
		const running = agentStatus === 'processing';
		const durations = message.content
			.filter((c): c is ToolUseBlock => c.type === 'tool_use')
			.map((tool) => {
				if (tool.durationMs !== undefined || !running || !tool.startedAt) return tool.durationMs;
				const elapsed = now - Date.parse(tool.startedAt);
				return Number.isFinite(elapsed) ? elapsed : undefined;
			});
		if (durations.length === 0 || durations.some((d) => d === undefined)) return undefined;
		const longest = Math.max(...(durations as number[]));
		return running && longest < 1000 ? undefined : longest;
	});

	const roleConfig = $derived.by((): { gradient: string; icon: IconName; name: string } => {
		switch (roleCategory) {
			case 'compact':
				return {
					gradient: 'from-amber-500 to-orange-600',
					icon: 'lucide:layers',
					name: 'System'
				};
			case 'reasoning':
				return {
					gradient: 'from-emerald-500 to-green-600',
					icon: 'lucide:lightbulb',
					name: 'Reasoning'
				};
			case 'agent':
				return {
					gradient: 'from-sky-500 to-blue-600',
					icon: 'lucide:wrench',
					name: 'Tool'
				};
			case 'assistant':
				return {
					gradient: 'from-violet-500 to-violet-600',
					icon: 'lucide:brain-circuit',
					name: 'Assistant'
				}
			case 'user':
				return {
					gradient: 'from-slate-500 to-slate-600',
					icon: 'lucide:user',
					name: 'User'
				}
			default:
				return {
					gradient: 'from-gray-500 to-gray-600',
					icon: 'lucide:circle-question-mark',
					name: 'Unknown'
				};
		}
	});

	// Handle click events for dynamically created copy buttons
	function handleMessageClick(event: MouseEvent) {
		const target = event.target as HTMLElement;
		if (target.classList.contains('copy-file-btn')) {
			handleCopyFileContent(event);
		}
	}

	// Handle keyboard events for message bubble
	function handleBubbleKeydown(event: KeyboardEvent) {
		if (event.key === 'Enter') {
			handleMessageClick(event as unknown as MouseEvent);
		}
	}

	// Modal handlers
	function openDebugInfoModal() {
		showDebugPopup = true;
	}

	function closeDebugInfoModal() {
		showDebugPopup = false;
	}

	// Handle restore button click - check conflicts first
	async function handleRestore() {
		// Not saved yet as far as this client knows — there is no checkpoint.
		if (isUnconfirmedMessage(message) || appState.isLoading) return;
		if (!messageId) {
			addNotification({
				type: 'error',
				title: 'Restore Failed',
				message: 'Message ID not found',
				duration: 3000
			});
			return;
		}

		const currentSessionId = sessionState.currentSession?.id;
		if (!currentSessionId) return;

		try {
			const conflictCheck = await snapshotService.checkConflicts(messageId, currentSessionId);

			if (conflictCheck.hasConflicts) {
				// Show conflict resolution modal
				conflictList = conflictCheck.conflicts;
				showConflictModal = true;
			} else {
				// No conflicts - show simple confirmation
				showRestoreConfirm = true;
			}
		} catch (error) {
			debug.error('chat', 'Error checking conflicts:', error);
			// Fallback to simple confirmation
			showRestoreConfirm = true;
		}
	}

	// Execute restore with optional conflict resolutions
	async function executeRestore(resolutions?: ConflictResolution) {
		if (!messageId || !sessionState.currentSession?.id) return;

		processingRestore = true;

		try {
			await snapshotService.restore(
				messageId,
				sessionState.currentSession.id,
				resolutions
			);

			await loadMessagesForSession(sessionState.currentSession.id);
		} catch (error) {
			debug.error('chat', 'Restore error:', error);
			addNotification({
				type: 'error',
				title: 'Restore Failed',
				message: error instanceof Error ? error.message : 'Unknown error',
				duration: 5000
			});
		} finally {
			processingRestore = false;
		}
	}

	// Confirm simple restore (no conflicts)
	async function confirmRestore() {
		showRestoreConfirm = false;
		await executeRestore();
	}

	// Confirm restore with conflict resolutions
	async function confirmConflictRestore(resolutions: ConflictResolution) {
		await executeRestore(resolutions);
	}

	// A user or assistant message can be attached to the one being written —
	// "do what this said", or quoting an answer back.
	const canMention = $derived((roleCategory === 'user' || roleCategory === 'assistant') && !!messageId);
	function handleMention() {
		if (messageId) void captureToChat('chat-message', { messageId });
	}

	// Handle edit button click
	async function handleEdit() {
		// Not saved yet as far as this client knows — nothing to rewind to.
		if (isUnconfirmedMessage(message) || appState.isLoading) return;
		if (!messageId) {
			addNotification({
				type: 'error',
				title: 'Edit Failed',
				message: 'Message ID not found',
				duration: 3000
			});
			return;
		}

		// Extract message text and attachments, each under the number its text uses
		const textParts: string[] = [];
		const found: Array<Promise<EditAttachment | null>> = [];

		if (roleCategory === 'user' && message.type === 'user' && 'content' in message) {
			for (const item of message.content) {
				if (item.type === 'text') {
					// The server's note about a file it couldn't keep is not something the user wrote.
					if (!/^\[Attachment @\d+ .*\]$/s.test(item.text)) textParts.push(item.text);
				} else if (item.type === 'image' || item.type === 'document') {
					const mediaType = item.mediaType || (item.type === 'image' ? 'image/png' : 'application/pdf');
					const extension = mediaType.split('/')[1] || 'bin';
					// Uploaded files go back by their stored id; the bytes stay on the server.
					found.push(Promise.resolve({
						type: item.type,
						...(item.blob ? { blob: item.blob } : { data: item.data }),
						mediaType,
						fileName: item.title || `${item.type === 'image' ? 'image' : 'document'}-${found.length + 1}.${extension}`
					}));
				} else if (item.type === 'file' && item.source && isReferenceKind(item.source.kind) && item.source.path) {
					// A mentioned project file, skill or subagent was never copied: mention it again.
					const document = referenceDocument({ ...item.source, path: item.source.path });
					found.push(Promise.resolve({
						type: 'document',
						data: textToBase64(document.text),
						mediaType: CONTEXT_MEDIA_TYPE,
						fileName: document.fileName
					}));
				} else if (item.type === 'file' && item.blob) {
					// The stored original, as attached — not the chat's copy the agent may have changed.
					found.push(Promise.resolve({
						type: item.mediaType.startsWith('image/') ? 'image' : 'document',
						blob: item.blob,
						size: item.size,
						...(item.source && { context: item.source }),
						mediaType: item.mediaType,
						fileName: item.title || `attachment-${found.length + 1}`
					}));
				} else if (item.type === 'file') {
					// Saved to the session's folder rather than kept in the message: read it back.
					const fileName = item.title || `attachment-${found.length + 1}`;
					found.push(
						ws.http('files:read-content', { path: item.path })
							.then((response): EditAttachment | null => response.content
								? {
									type: item.mediaType.startsWith('image/') ? 'image' : 'document',
									data: response.content,
									mediaType: item.mediaType,
									fileName
								}
								: null)
							.catch((error) => {
								debug.warn('chat', `Could not read ${item.path} back for editing:`, error);
								return null;
							})
					);
				}
			}
		}
		const resolved = await Promise.all(found);
		const messageAttachments = resolved.filter((attachment): attachment is EditAttachment => attachment !== null);

		// A file that couldn't be read back is left out; `@N` follows, the way
		// removing it from the box would.
		let messageText = textParts.join('\n\n');
		const lost = resolved.length - messageAttachments.length;
		if (lost > 0) {
			const renumbered = new Map<number, number | string>();
			let next = 0;
			resolved.forEach((attachment, i) => {
				if (attachment) renumbered.set(i + 1, ++next);
			});
			messageText = rewriteMentions(messageText, (index) => {
				if (index > resolved.length) return null;
				return renumbered.get(index) ?? 'a file that is no longer available';
			});
			addNotification({
				type: 'warning',
				title: 'Some files are gone',
				message: `${lost} attached ${lost === 1 ? 'file is' : 'files are'} no longer on disk and won't be in the edit.`,
				duration: 4000
			});
		}

		// Enter edit mode; where it rewinds to is resolved by the server on submit
		if (!startEdit(messageId, messageText, messageTimestamp, messageAttachments)) return;

		// Populate input with message text
		setInputText(messageText, true);
	}

	// Get message text preview for dialog
	function getMessagePreview(): string {
		if (message.type === 'user' && 'content' in message) {
			const textParts: string[] = [];
			for (const item of message.content) {
				if (item.type === 'text' && 'text' in item) {
					textParts.push((item as any).text);
				}
			}
			const fullText = textParts.join(' ');
			return fullText.length > 85 ? fullText.substring(0, 85) + '...' : fullText;
		}
		return 'this checkpoint';
	}
</script>

{#if settings.chatAppearance === 'compact'}
	<div
		class="group transition-opacity py-1 relative isolate {shouldBeDimmed ? 'opacity-40 cursor-not-allowed pointer-events-none' : ''}"
		onclick={handleMessageClick}
		role="button"
		tabindex="0"
		onkeydown={handleBubbleKeydown}
	>
		{#if isRailMessage}
			<!-- Continuous timeline rail — bridges the gap to adjacent rail messages -->
			<div
				class="absolute -z-10 w-0.5 rounded-full bg-slate-300 dark:bg-slate-700 left-[6px] {railConnectUp ? 'top-0' : 'top-[14px]'} {railConnectDown ? '-bottom-2' : 'bottom-[10px]'}"
			></div>
		{/if}
		<MessageBubbleCompact
			{message}
			{messageTimestamp}
			{isLastUserMessage}
			{roleConfig}
			{roleCategory}
			{agentStatus}
			{formatTime}
			onCopy={copyToClipboard}
			onRestore={handleRestore}
			onEdit={handleEdit}
			onMention={canMention ? handleMention : undefined}
		/>
	</div>
{:else}
	<div
		class="flex {roleCategory === 'user' ? 'justify-end my-6 md:my-8' : 'justify-start mb-2 md:mb-4'} group transition-opacity {shouldBeDimmed ? 'opacity-40 cursor-not-allowed' : ''}"
		onclick={handleMessageClick}
		role="button"
		tabindex="0"
		onkeydown={handleBubbleKeydown}
	>
		<div class="flex items-start space-x-2 md:space-x-3 max-w-[95%] md:max-w-[85%] lg:max-w-[75%] {shouldBeDimmed ? 'pointer-events-none' : ''}"
	>
			{#if roleCategory !== 'user'}
				<!-- Avatar for assistant/system -->
				<div class="flex-shrink-0 w-7 h-7 relative top-1.5 md:w-8 md:h-8 bg-gradient-to-br {roleConfig.gradient} rounded-full flex items-center justify-center">
					<Icon name={roleConfig.icon} class="text-white w-3.5 h-3.5 md:w-4 md:h-4" />
				</div>
			{/if}

			<!-- Message content -->
			<div class="grid space-y-1 md:space-y-2 min-w-44">
				<!-- Message bubble -->
				<MessageBubbleClassic
					{message}
					{messageTimestamp}
					{isLastUserMessage}
					{roleConfig}
					{roleCategory}
					{agentStatus}
					{agentDurationMs}
					{formatTime}
					onCopy={copyToClipboard}
					onRestore={handleRestore}
					onEdit={handleEdit}
					onShowDebug={openDebugInfoModal}
					onMention={canMention ? handleMention : undefined}
				/>
			</div>

			{#if roleCategory === 'user'}
				<!-- User avatar -->
				<div class="flex-shrink-0 w-7 h-7 relative top-1.5 md:w-8 md:h-8 bg-gradient-to-br {roleConfig.gradient} rounded-full flex items-center justify-center">
					<Icon name={roleConfig.icon} class="text-white w-4 h-4" />
				</div>
			{/if}
		</div>
	</div>
{/if}

<!-- Debug Info Popup -->
<DebugModal
	bind:isOpen={showDebugPopup}
	{message}
	onClose={closeDebugInfoModal}
/>

<!-- Undo Confirmation Dialog -->
<Dialog
	bind:isOpen={showRestoreConfirm}
	type="warning"
	title="Undo to Checkpoint"
	message={`Are you sure you want to undo to this checkpoint?
"${getMessagePreview()}"
This will restore your conversation to this point.`}
	confirmText="Undo"
	cancelText="Cancel"
	showCancel={true}
	onConfirm={confirmRestore}
	onClose={() => {
		showRestoreConfirm = false;
	}}
/>

<!-- Conflict Resolution Modal -->
<ConflictResolutionModal
	bind:isOpen={showConflictModal}
	conflicts={conflictList}
	onConfirm={confirmConflictRestore}
	onClose={() => {
		conflictList = [];
	}}
/>

<style>
	/* Animate chevron icon when details are opened */
	:global(details[open] summary .iconify) {
		transform: rotate(90deg);
	}

	/* Improve details styling */
	:global(details summary) {
		list-style: none;
	}

	:global(details summary::-webkit-details-marker) {
		display: none;
	}
</style>

<!--
  Message Header Component

  Features:
  - Timestamp display
  - Sender name and role badge
  - Agent status indicator
  - Action buttons (copy, undo, edit, token usage, debug)
-->

<script lang="ts">
	import type { FrontendMessage } from '$frontend/stores/core/sessions.svelte';
	import { isUnconfirmedMessage } from '$frontend/utils/unconfirmed-messages';
	import type { IconName } from '$shared/types/ui/icons';
	import type { ToolStatus } from '$frontend/utils/chat/tool-status';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { appState } from '$frontend/stores/core/app.svelte';
	import { formatDuration } from '$frontend/utils/format';

	const {
		message,
		messageTimestamp,
		isLastUserMessage = false,
		roleConfig,
		roleCategory,
		agentStatus,
		agentDurationMs,
		formatTime,
		onCopy,
		onRestore,
		onEdit,
		onShowDebug,
		onMention
	}: {
		message: FrontendMessage;
		messageTimestamp: string;
		isLastUserMessage?: boolean;
		roleConfig: { gradient: string; icon: IconName; name: string };
		roleCategory: 'user' | 'assistant' | 'agent' | string;
		agentStatus: ToolStatus | null;
		/** How long the message's tool calls took — counting up while they run. */
		agentDurationMs?: number;
		formatTime: (timestamp?: string) => string;
		onCopy: () => void;
		onRestore: () => void;
		onEdit: () => void;
		onShowDebug: () => void;
		/** Attach this message to the message being written, as `@N`. */
		onMention?: () => void;
	} = $props();

	// Undo and edit act on the saved message; there is none while a turn runs
	// or before the server confirmed this one.
	const unconfirmed = $derived(isUnconfirmedMessage(message));
	const historyActionsDisabled = $derived(appState.isLoading || unconfirmed);

	// State untuk copy button
	let isCopied = $state(false);

	// Handle copy dengan perubahan icon
	function handleCopy() {
		onCopy();
		isCopied = true;
		setTimeout(() => {
			isCopied = false;
		}, 1000);
	}
</script>

<div class="flex items-center justify-between gap-3 h-8 px-3 md:px-4 py-1 border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800">
	<!-- Timestamp and Type -->
	<div class="flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap">
		<span class="min-w-0 truncate text-xs text-slate-500 dark:text-slate-400 font-medium">
			{formatTime(messageTimestamp)}
		</span>
		<span class="w-1 h-1 shrink-0 bg-current rounded-full opacity-50"></span>
		<div class="flex min-w-0 shrink-[999] items-center gap-1.5">
			<span class="min-w-0 truncate text-xs text-slate-400 dark:text-slate-500 capitalize">
				{roleConfig.name}
			</span>
			<!-- Agent Status Indicator -->
			{#if agentStatus}
				{#if agentStatus === 'processing'}
					<span title="Agent is processing...">
						<Icon name="lucide:loader" class="w-3 h-3 text-violet-500 dark:text-violet-400 animate-spin" />
					</span>
				{:else if agentStatus === 'waiting'}
					<span title="Waiting for your input...">
						<Icon name="lucide:message-circle-question-mark" class="w-3 h-3 text-amber-500 dark:text-amber-400" />
					</span>
				{:else if agentStatus === 'success'}
					<span title="Agent completed successfully">
						<Icon name="lucide:check" class="w-3 h-3 text-green-500 dark:text-green-400" />
					</span>
				{:else if agentStatus === 'error'}
					<span title="Agent encountered an error">
						<Icon name="lucide:x" class="w-3 h-3 text-red-500 dark:text-red-400" />
					</span>
				{:else if agentStatus === 'interrupted'}
					<span title="Stopped before it finished">
						<Icon name="lucide:circle-slash" class="w-3 h-3 text-slate-400 dark:text-slate-500" />
					</span>
				{/if}
			{/if}
			{#if agentDurationMs !== undefined}
				<span class="text-xs text-slate-400 dark:text-slate-500 tabular-nums" title="How long the tool calls took">{formatDuration(agentDurationMs)}</span>
			{/if}
		</div>
	</div>

	<!-- Compact Actions - Always visible but subtle -->
	<div class="flex shrink-0 items-center space-x-1 -mr-1">
		<!-- Copy button - hanya untuk user dan assistant (tidak untuk agent) -->
		{#if roleCategory === 'user' || roleCategory === 'assistant'}
			<button
				onclick={handleCopy}
				class="inline-flex p-1.5 rounded-md hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors"
				aria-label={isCopied ? "Copied" : "Copy message"}
				title={isCopied ? "Copied!" : "Copy message"}
			>
				<Icon name={isCopied ? "lucide:check" : "lucide:copy"} class="w-3.5 h-3.5" />
			</button>
			{#if onMention && !unconfirmed}
				<button
					onclick={onMention}
					class="inline-flex p-1.5 rounded-md hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors"
					aria-label="Mention in chat"
					title="Mention in chat"
				>
					<Icon name="lucide:at-sign" class="w-3.5 h-3.5" />
				</button>
			{/if}
		{/if}

		<!-- Undo and Edit buttons for user messages (disabled saat streaming) -->
		{#if roleCategory === 'user'}
			<!-- Undo button (not shown for last user message) -->
			{#if !isLastUserMessage}
				<button
					onclick={onRestore}
					disabled={historyActionsDisabled}
					class="inline-flex p-1.5 rounded-md transition-colors {historyActionsDisabled ? 'cursor-not-allowed opacity-40' : 'hover:bg-slate-200 dark:hover:bg-slate-600'}"
					aria-label="Undo to this checkpoint"
					title={unconfirmed ? 'Sending…' : 'Undo to this checkpoint'}
				>
					<Icon name="lucide:undo-2" class="w-3.5 h-3.5" />
				</button>
			{/if}

			<!-- Edit button for user messages -->
			<button
				onclick={onEdit}
				disabled={historyActionsDisabled}
				class="inline-flex p-1.5 rounded-md transition-colors {historyActionsDisabled ? 'cursor-not-allowed opacity-40' : 'hover:bg-slate-200 dark:hover:bg-slate-600'}"
				aria-label="Edit message"
				title={unconfirmed ? 'Sending…' : 'Edit message'}
			>
				<Icon name="lucide:pencil" class="w-3.5 h-3.5" />
			</button>
		{/if}

		<!-- Debug toggle button -->
		<button
			onclick={onShowDebug}
			class="inline-flex p-1.5 rounded-md hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors"
			aria-label="Show debug info"
			title="Debug info"
		>
			<Icon name="lucide:bug" class="w-3.5 h-3.5" />
		</button>
	</div>
</div>

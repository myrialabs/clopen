<script lang="ts">
	/**
	 * Messages sent while the AI works, as rows at the top of the composer
	 * (same placement as the changes summary, for the same reason: nothing
	 * floats over the conversation).
	 *
	 * The server hands them to the running response at its next step — once
	 * the command or tool it is on has finished — and a row leaves the list
	 * when the AI has taken it in and it shows in the conversation. One sent
	 * for another engine or model waits for the response to end and starts the
	 * next one. A stopped or failed response pauses the queue — what was queued
	 * behind it may no longer make sense — and each row can then be sent on
	 * purpose.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { messageQueueState, removeQueued, sendQueuedNow, type QueuedMessage } from '$frontend/stores/ui/message-queue.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import { chatMessageClip, type ClipSource } from '$frontend/utils/rich-clipboard';
	import { copyClipPayload } from '$frontend/utils/rich-clipboard-dom';

	interface Props {
		isLoading: boolean;
		onEdit: (item: QueuedMessage) => void;
	}

	const { isLoading, onEdit }: Props = $props();

	const items = $derived(messageQueueState.items);
	const delivering = $derived(items.filter((item) => item.state === 'delivering').length);

	/** Copy a queued message with its files, the way a sent one copies. */
	function copyQueued(item: QueuedMessage) {
		const sources = (item.attachments ?? []).map((attachment): ClipSource => ({
			name: attachment.fileName,
			mediaType: attachment.mediaType,
			...(attachment.size !== undefined && { size: attachment.size }),
			...(attachment.blob && { blob: attachment.blob }),
			...(attachment.data !== undefined && { data: attachment.data }),
			...(attachment.context && { context: attachment.context })
		}));
		const clip = chatMessageClip(item.text, sources);
		const copied = clip ? copyClipPayload(clip) : copyText(item.text);
		void Promise.resolve(copied).then((ok) => {
			addNotification(
				ok
					? { type: 'success', title: 'Message copied', message: 'Paste it into a chat or a note', duration: 2000 }
					: { type: 'error', title: 'Could not copy the message', message: 'The browser refused the clipboard', duration: 3000 }
			);
		});
	}

	function preview(item: QueuedMessage): string {
		const text = item.text.trim();
		if (text) return text;
		return item.attachmentCount === 1 ? '1 attachment' : `${item.attachmentCount} attachments`;
	}
</script>

{#if items.length > 0}
	<div class="border-b border-slate-200 dark:border-slate-700">
		<div class="flex items-center gap-2.5 min-h-9 px-4 text-sm font-medium text-slate-600 dark:text-slate-300">
			<Icon name={isLoading ? 'lucide:list-ordered' : 'lucide:hourglass'} class="w-4 h-4 shrink-0" />
			{#if isLoading && delivering > 0}
				<span class="truncate">Sending to the AI…</span>
			{:else if isLoading}
				<span class="truncate">Joins after the current step</span>
			{:else}
				<span class="truncate">Paused · sends after your next message</span>
			{/if}
		</div>
		<ul class="max-h-40 overflow-y-auto px-2 pb-1.5">
			{#each items as item, i (item.id)}
				<li class="group flex items-center gap-2.5 rounded-lg pl-2 pr-px py-0.5 hover:bg-slate-50 dark:hover:bg-slate-800/60">
					{#if item.state === 'delivering'}
						<Icon name="lucide:loader-circle" class="w-4 h-4 shrink-0 text-slate-400 animate-spin" />
					{:else}
						<span class="text-xs text-slate-400 tabular-nums shrink-0 w-4 text-center">{i + 1}.</span>
					{/if}
					<span class="flex-1 min-w-0 truncate text-sm text-slate-700 dark:text-slate-300" title={item.text}>
						{preview(item)}
					</span>
					{#if item.attachmentCount > 0 && item.text.trim()}
						<Icon name="lucide:paperclip" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
					{/if}
					{#if item.state === 'delivering'}
						<!-- Handed to the AI: no longer the user's to change. Keeps the row height. -->
						<span class="w-7 h-7 shrink-0"></span>
					{:else}
						<!-- Actions sit together, apart from the text. -->
						<div class="flex items-center shrink-0">
							{#if !isLoading}
								<button
									type="button"
									class="flex items-center justify-center w-7 h-7 shrink-0 rounded-md text-violet-600 dark:text-violet-400 hover:bg-violet-500/10 transition-colors"
									onclick={() => sendQueuedNow(item.id)}
									title="Send now"
									aria-label="Send now"
								>
									<Icon name="lucide:send-horizontal" class="w-3.5 h-3.5" />
								</button>
							{/if}
							<button
								type="button"
								class="flex items-center justify-center w-7 h-7 shrink-0 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
								onclick={() => copyQueued(item)}
								title="Copy"
								aria-label="Copy queued message"
							>
								<Icon name="lucide:copy" class="w-3.5 h-3.5" />
							</button>
							<button
								type="button"
								class="flex items-center justify-center w-7 h-7 shrink-0 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
								onclick={() => onEdit(item)}
								title="Edit"
								aria-label="Edit queued message"
							>
								<Icon name="lucide:pencil" class="w-3.5 h-3.5" />
							</button>
							<button
								type="button"
								class="flex items-center justify-center w-7 h-7 shrink-0 rounded-md text-slate-500 hover:text-red-500 hover:bg-red-500/10 transition-colors"
								onclick={() => removeQueued(item.id)}
								title="Remove"
								aria-label="Remove queued message"
							>
								<Icon name="lucide:x" class="w-3.5 h-3.5" />
							</button>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	</div>
{/if}

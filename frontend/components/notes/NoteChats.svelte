<!-- The chats a note or a task was sent to: what each is doing, and the way there. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { CHAT_STATES, chatTitle, openNoteChat } from '$frontend/services/notes/note-chats';
	import { formatRelativeTime } from '$frontend/utils/format';
	import type { NoteChat } from '$shared/types/database/schema';

	const { chats }: { chats: NoteChat[] } = $props();

	/** Rows shown before "Show all", so a long history does not push the text away. */
	const SHOWN = 3;
	let expanded = $state(false);
	const shown = $derived(expanded ? chats : chats.slice(0, SHOWN));
</script>

<div class="flex flex-col">
	<div class="flex items-center gap-2 px-1 pb-1 text-xs text-slate-500 dark:text-slate-400">
		<span>Chats</span>
		{#if chats.length > SHOWN}
			<button type="button" onclick={() => (expanded = !expanded)} class="font-medium text-violet-600 dark:text-violet-400 hover:underline">
				{expanded ? 'Show fewer' : `Show all ${chats.length}`}
			</button>
		{/if}
	</div>
	<div class="flex flex-col max-h-40 overflow-y-auto">
		{#each shown as chat (chat.session_id)}
			{@const state = CHAT_STATES[chat.state]}
			<button
				type="button"
				onclick={() => void openNoteChat(chat)}
				title="Open this chat"
				class="flex items-center gap-2 px-1 py-1 rounded-md text-left text-xs hover:bg-violet-500/10 transition-colors"
			>
				<Icon name={state.icon} class="w-3.5 h-3.5 shrink-0 {state.tone}" />
				<span class="flex-1 min-w-0 truncate text-slate-800 dark:text-slate-100">{chatTitle(chat)}</span>
				<span class="shrink-0 text-slate-500 dark:text-slate-400">{state.label}{chat.state === 'working' || chat.state === 'waiting' ? '' : ` · ${formatRelativeTime(chat.at)}`}</span>
			</button>
		{/each}
	</div>
</div>

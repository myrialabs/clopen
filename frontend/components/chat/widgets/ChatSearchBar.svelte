<!-- Search in the chat on screen (see `chat-search.svelte.ts`). -->
<script lang="ts">
	import { untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { sessionState } from '$frontend/stores/core/sessions.svelte';
	import {
		chatSearch,
		closeChatSearch,
		refreshChatSearch,
		setChatSearchQuery,
		stepChatMatch
	} from '$frontend/stores/ui/chat-search.svelte';

	let input = $state<HTMLInputElement>();

	const count = $derived(chatSearch.messageIds.length);
	const summary = $derived.by(() => {
		if (!chatSearch.query.trim()) return '';
		if (chatSearch.status === 'failed') return 'Search failed';
		if (count > 0) return `${chatSearch.index + 1} of ${count}`;
		return chatSearch.status === 'done' ? 'No matches' : '';
	});

	// Asked for by the user: put the cursor in the field. Opened at a result there
	// is nothing to type yet, and focusing would raise the keyboard on a phone.
	$effect(() => {
		if (chatSearch.focus === 0 || !input) return;
		input.focus();
		input.select();
	});

	// Another chat came on screen.
	$effect(() => {
		const current = sessionState.currentSession?.id;
		if (current !== chatSearch.sessionId) untrack(closeChatSearch);
	});

	// The end of the chat moved: a message was saved, or the chat was restored.
	const lastSavedId = $derived.by(() => {
		for (let i = sessionState.messages.length - 1; i >= 0; i--) {
			const message = sessionState.messages[i];
			if (message.type === 'stream_event' || 'optimistic' in message) continue;
			const id = (message as { messageId?: string }).messageId;
			if (id) return id;
		}
		return null;
	});
	$effect(() => {
		void lastSavedId;
		const timer = setTimeout(refreshChatSearch, 500);
		return () => clearTimeout(timer);
	});

	function handleKeydown(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key === 'Enter') {
			event.preventDefault();
			stepChatMatch(event.shiftKey ? 'newer' : 'older');
		} else if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			closeChatSearch();
		}
	}

	const buttonClass =
		'flex items-center justify-center w-7 h-7 shrink-0 bg-transparent border-none rounded-md text-slate-500 transition-colors hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100 disabled:opacity-40 disabled:cursor-not-allowed';
</script>

<div
	role="search"
	aria-label="Search in this chat"
	class="flex items-center gap-1 shrink-0 px-3 py-1.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
>
	<Icon
		name={chatSearch.status === 'searching' ? 'lucide:loader-circle' : 'lucide:search'}
		class="w-4 h-4 shrink-0 text-slate-400 {chatSearch.status === 'searching' ? 'animate-spin' : ''}"
	/>
	<input
		bind:this={input}
		type="text"
		value={chatSearch.query}
		oninput={(event) => setChatSearchQuery(event.currentTarget.value)}
		onkeydown={handleKeydown}
		placeholder="Search in this chat"
		aria-label="Search in this chat"
		maxlength="500"
		autocomplete="off"
		class="flex-1 min-w-0 px-1.5 py-1 bg-transparent border-none outline-none text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500"
	/>
	<span class="shrink-0 px-1 text-xs tabular-nums text-slate-500 dark:text-slate-400" aria-live="polite">{summary}</span>
	<button type="button" class={buttonClass} disabled={count === 0} onclick={() => stepChatMatch('older')} title="Older match (Enter)" aria-label="Older match">
		<Icon name="lucide:chevron-up" class="w-4 h-4" />
	</button>
	<button type="button" class={buttonClass} disabled={count === 0} onclick={() => stepChatMatch('newer')} title="Newer match (Shift+Enter)" aria-label="Newer match">
		<Icon name="lucide:chevron-down" class="w-4 h-4" />
	</button>
	<button type="button" class={buttonClass} onclick={closeChatSearch} title="Close search (Esc)" aria-label="Close search">
		<Icon name="lucide:x" class="w-4 h-4" />
	</button>
</div>

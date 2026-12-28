/**
 * Chat Search Store
 *
 * Finding text in the chat on screen: the search bar, the messages that match
 * and which of them is current. The server searches the whole branch, so a
 * match can be in a part of the chat that is not loaded; ChatMessages loads it
 * and scrolls there (see `jump`).
 *
 * A result of the search over all chats (Sessions, Quick Search) opens here
 * too, at the message it found and with the same words, so the next match is
 * one key away.
 */

import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import { sessionState, setCurrentSession } from '$frontend/stores/core/sessions.svelte';
import type { SearchMode } from '$shared/utils/text-search';
import type { ChatSession } from '$shared/types/database/schema';

interface ChatSearchState {
	isOpen: boolean;
	/** The chat being searched. */
	sessionId: string | null;
	query: string;
	status: 'idle' | 'searching' | 'done' | 'failed';
	/** Messages that match, oldest first. */
	messageIds: string[];
	/** How they match, to mark the same places in them. */
	mode: SearchMode;
	/** Accept the words apart from each other: for a result of the search over all chats. */
	anyOrder: boolean;
	/** Position in `messageIds` of the match being looked at, -1 for none. */
	index: number;
	/** Bumped for every time the chat has to scroll to the current match. */
	jump: number;
	/** Bumped to put the cursor in the search field; 0 leaves it where it is. */
	focus: number;
}

const EMPTY = { query: '', status: 'idle', messageIds: [], mode: 'phrase', anyOrder: false, index: -1 } as const;

export const chatSearch = $state<ChatSearchState>({
	isOpen: false,
	sessionId: null,
	...EMPTY,
	messageIds: [],
	jump: 0,
	focus: 0
});

const TYPING_PAUSE_MS = 200;
let typingTimer: ReturnType<typeof setTimeout> | undefined;
/** Which search is the latest: an answer to an earlier one is dropped. */
let latest = 0;

/** The message being looked at. */
export function currentChatMatch(): string | null {
	return chatSearch.isOpen ? (chatSearch.messageIds[chatSearch.index] ?? null) : null;
}

function clearResults(): void {
	latest++;
	clearTimeout(typingTimer);
	Object.assign(chatSearch, { ...EMPTY, messageIds: [] });
}

/** Open the search bar for the chat on screen, or go back to its field. */
export function openChatSearch(): void {
	const sessionId = sessionState.currentSession?.id;
	if (!sessionId) return;
	if (chatSearch.sessionId !== sessionId) clearResults();
	chatSearch.sessionId = sessionId;
	chatSearch.isOpen = true;
	chatSearch.focus++;
}

export function closeChatSearch(): void {
	clearResults();
	chatSearch.isOpen = false;
	chatSearch.sessionId = null;
	chatSearch.focus = 0;
}

/** The typed words changed: search once typing pauses. */
export function setChatSearchQuery(query: string): void {
	clearTimeout(typingTimer);
	latest++;
	chatSearch.query = query;
	chatSearch.anyOrder = false;
	if (!query.trim()) {
		clearResults();
		chatSearch.query = query;
		return;
	}
	chatSearch.status = 'searching';
	typingTimer = setTimeout(() => void search({ jump: true }), TYPING_PAUSE_MS);
}

/**
 * Search again because the chat changed (an answer finished, a restore). The
 * match being looked at stays current and nothing scrolls.
 */
export function refreshChatSearch(): void {
	if (!chatSearch.isOpen || chatSearch.status !== 'done') return;
	void search({ jump: false, prefer: currentChatMatch() });
}

/** How many messages match; null when the search failed or a later one took over. */
async function search(options: { jump: boolean; prefer?: string | null }): Promise<number | null> {
	const { sessionId, query } = chatSearch;
	if (!sessionId || !query.trim()) return null;
	const mine = ++latest;
	try {
		const result = await ws.http('messages:search', { session_id: sessionId, query, any_order: chatSearch.anyOrder });
		if (mine !== latest) return null;
		const preferred = options.prefer ? result.messageIds.indexOf(options.prefer) : -1;
		chatSearch.messageIds = result.messageIds;
		chatSearch.mode = result.mode;
		// A chat is read from its end, so the newest match comes first.
		chatSearch.index = preferred >= 0 ? preferred : result.messageIds.length - 1;
		chatSearch.status = 'done';
		if (options.jump && result.messageIds.length > 0) chatSearch.jump++;
		return result.messageIds.length;
	} catch (error) {
		if (mine !== latest) return null;
		debug.error('chat', 'Chat search failed:', error);
		chatSearch.messageIds = [];
		chatSearch.index = -1;
		chatSearch.status = 'failed';
		return null;
	}
}

/** Go to the next older or newer match, around the ends. */
export function stepChatMatch(direction: 'older' | 'newer'): void {
	const count = chatSearch.messageIds.length;
	if (count === 0) return;
	chatSearch.index = (chatSearch.index + (direction === 'older' ? -1 : 1) + count) % count;
	chatSearch.jump++;
}

/**
 * Open a session at what a search over all chats found in it. `messageId` is
 * the message it named; without one (found by its title, or opened before the
 * answer was in) the chat is searched, and simply opens when nothing matches.
 */
export async function openSessionAtMatch(session: ChatSession, query: string, messageId?: string): Promise<void> {
	await setCurrentSession(session);
	// Another chat was opened while this one was loading.
	if (sessionState.currentSession?.id !== session.id) return;
	closeChatSearch();
	chatSearch.sessionId = session.id;
	chatSearch.query = query.trim();
	chatSearch.anyOrder = true;
	chatSearch.status = 'searching';
	chatSearch.isOpen = true;
	const count = await search({ jump: true, prefer: messageId });
	if (count === 0 && !messageId) closeChatSearch();
}

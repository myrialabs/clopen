/**
 * Message Queue Store
 *
 * Messages sent while the AI is still working wait in a queue on the server
 * until the running turn takes them in at its next step — or, when they ask
 * for another engine or model, until the turn is over (see
 * backend/ws/chat/composer.ts). This mirrors that queue for the session on
 * screen; the server is the source of truth.
 */

import ws from '$frontend/utils/ws';
import { sessionState } from '$frontend/stores/core/sessions.svelte';
import type { ContextSource } from '$shared/types/mentions';

/** A queued file, by its stored id — or its bytes, for a small snapshot. */
export interface QueuedAttachment {
	type: string;
	mediaType: string;
	fileName: string;
	data?: string;
	blob?: string;
	size?: number;
	context?: ContextSource;
}

export interface QueuedMessage {
	id: string;
	createdAt: string;
	text: string;
	attachmentCount: number;
	/** Its files in `@N` order, for copying it with them. */
	attachments?: QueuedAttachment[];
	/** `delivering`: handed to the running turn, not yet taken in — no longer editable. */
	state: 'waiting' | 'delivering';
}

const state = $state<{ chatSessionId: string | null; items: QueuedMessage[] }>({
	chatSessionId: null,
	items: []
});

/** Replace the mirror with the server's queue for a session. */
export function setQueue(chatSessionId: string, items: QueuedMessage[]) {
	state.chatSessionId = chatSessionId;
	state.items = items;
}

export function removeQueued(id: string) {
	const chatSessionId = sessionState.currentSession?.id;
	if (!chatSessionId) return;
	ws.emit('chat:queue-remove', { chatSessionId, id });
}

export function sendQueuedNow(id: string) {
	const chatSessionId = sessionState.currentSession?.id;
	if (!chatSessionId) return;
	ws.emit('chat:queue-send-now', { chatSessionId, id });
}

/** Pull a queued message back out so it can be changed. */
export async function takeQueued(id: string) {
	const chatSessionId = sessionState.currentSession?.id;
	if (!chatSessionId) return null;
	return ws.http('chat:queue-take', { chatSessionId, id });
}

/** Call once during app initialization. */
export function setupMessageQueueListener() {
	ws.on('chat:queue', (data) => {
		if (data.chatSessionId !== sessionState.currentSession?.id) return;
		setQueue(data.chatSessionId, data.items);
	});
}

export const messageQueueState = {
	/** Items of the session on screen only — a stale session's queue reads empty. */
	get items(): QueuedMessage[] {
		return state.chatSessionId === sessionState.currentSession?.id ? state.items : [];
	}
};

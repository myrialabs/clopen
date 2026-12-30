/** What a chat is called everywhere it is listed. */

/** A chat nothing was sent in yet has no name of its own. */
export const NEW_CHAT_NAME = 'New chat';

/**
 * Its own name, else its first message.
 *
 * Until something is sent the server keeps a placeholder there ("Shared Chat -
 * shop (12/29/2026, …)"), which says nothing to a reader.
 */
export function chatTitle(chat: { title?: string | null; head_title?: string | null; message_count?: number | null }): string {
	if (!chat.message_count && !chat.head_title) return NEW_CHAT_NAME;
	return chat.title || chat.head_title || NEW_CHAT_NAME;
}

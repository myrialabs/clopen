/**
 * Message Formatter
 *
 * loadMessage() — DB row → UnifiedMessage
 *
 * After migration 029, the JSON blob in message is the single source of truth
 * — except for which message it is and what it follows, which the row's own
 * columns say. Blobs saved before that was enforced can carry another id, and a
 * client asking for "what came before" that id would find nothing.
 */

import type { DatabaseMessage } from '$shared/types/database/schema';
import type { UnifiedMessage } from '$shared/types/unified';

/** Parse a DatabaseMessage row into a UnifiedMessage. */
export function loadMessage(row: DatabaseMessage): UnifiedMessage {
	const message = JSON.parse(row.data) as UnifiedMessage;
	message.messageId = row.id;
	if (message.parent) message.parent.messageId = row.parent_message_id ?? null;
	return message;
}

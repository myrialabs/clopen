/**
 * Which agent conversation a turn continues.
 *
 * The composer sends the id its transcript ends on, but a client can be wrong
 * about it: right after a switch it may still hold the previous chat's
 * messages. Trusting it continued ANOTHER chat's conversation — of another
 * project, even — inside this one. So the id only counts when a message on
 * this chat's own branch carries it; otherwise the branch decides.
 */

import { messageQueries, sessionQueries } from '../database/queries';
import type { UnifiedMessage } from '$shared/types/unified';
import { debug } from '$shared/utils/logger';

export function resolveResumeSession(chatSessionId: string, claimed?: string | null): string | undefined {
	let latest: string | undefined;
	try {
		// Newest first: the claimed id is normally on the last reply.
		let messageId = sessionQueries.getHead(chatSessionId);
		while (messageId) {
			const row = messageQueries.getById(messageId);
			if (!row || row.session_id !== chatSessionId) break;
			messageId = row.parent_message_id || null;

			let message: UnifiedMessage;
			try {
				message = JSON.parse(row.data) as UnifiedMessage;
			} catch {
				continue;
			}
			if (message.type === 'user' || !message.sessionId || message.sessionId === chatSessionId) continue;
			if (!claimed || claimed === chatSessionId || message.sessionId === claimed) return message.sessionId;
			latest ??= message.sessionId;
		}
	} catch (error) {
		debug.error('chat', 'Failed to read the session to resume from the branch:', error);
	}
	if (claimed && claimed !== chatSessionId) {
		debug.warn('chat', `Chat ${chatSessionId} was asked to resume ${claimed}, which is not on its branch; using ${latest ?? 'a new conversation'}`);
	}
	return latest;
}

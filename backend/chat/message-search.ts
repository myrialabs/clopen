/**
 * Searching inside one chat.
 *
 * Only what the chat shows is searched: the active branch, without messages the
 * user undid, sub-agent messages (drawn inside their tool call) and synthetic
 * ones. The chat's own indexed text is read and compared here rather than asked
 * of the full-text index: that index only knows word starts, and it answers for
 * every chat at once, which takes seconds for a short word on a large database.
 */

import { getDatabase } from '../database';
import { foldText, searchModes, textMatcher, type SearchMode } from '$shared/utils/text-search';
import { getBranchIds } from './message-pages';

export interface ChatSearchResult {
	/** Messages that match, oldest first. */
	messageIds: string[];
	/** How they match, to mark the same places in them. */
	mode: SearchMode;
}

/**
 * `anyOrder` also accepts the words apart from each other, when no message has
 * them together. For a result of the search over all chats, which allows that:
 * opening it has to find something here too.
 */
export function searchChat(sessionId: string, query: string, options: { anyOrder?: boolean } = {}): ChatSearchResult {
	const modes = searchModes(query, options.anyOrder);
	if (modes.length === 0) return { messageIds: [], mode: 'phrase' };

	const rows = (
		getDatabase()
			.prepare(
				`SELECT map.message_id AS id, fts.text AS text
				 FROM messages_fts_map map
				 INNER JOIN messages_fts fts ON fts.rowid = map.fts_rowid
				 WHERE map.session_id = ?`
			)
			.all(sessionId) as Array<{ id: string; text: string }>
	).map((row) => ({ id: row.id, folded: foldText(row.text) }));

	for (const mode of modes) {
		const matches = textMatcher(query, mode);
		const hits = new Set(rows.filter((row) => matches(row.folded)).map((row) => row.id));
		if (hits.size === 0) continue;
		const messageIds = shownMessages(getBranchIds(sessionId).filter((id) => hits.has(id)));
		if (messageIds.length > 0) return { messageIds, mode };
	}
	return { messageIds: [], mode: modes[0] };
}

/** Those the chat draws as messages of their own, order kept. */
function shownMessages(ids: string[]): string[] {
	const db = getDatabase();
	const shown = new Set<string>();
	for (let start = 0; start < ids.length; start += 500) {
		const chunk = ids.slice(start, start + 500);
		const rows = db
			.prepare(
				`SELECT id FROM messages
				 WHERE id IN (${chunk.map(() => '?').join(',')})
				   AND json_extract(data, '$.parent.toolUseId') IS NULL
				   AND COALESCE(json_extract(data, '$.synthetic'), 0) = 0`
			)
			.all(...chunk) as Array<{ id: string }>;
		for (const row of rows) shown.add(row.id);
	}
	return ids.filter((id) => shown.has(id));
}

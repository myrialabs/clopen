import { getDatabase } from '../index';

/**
 * Which chats use which stored attachment (see migration 094 and
 * backend/chat/attachment-store.ts).
 */
export const attachmentRefQueries = {
	/** Mark `blobs` as used by a chat; a pair already recorded is left alone. */
	add(sessionId: string, blobs: Iterable<string>): void {
		const db = getDatabase();
		const insert = db.prepare(`INSERT OR IGNORE INTO attachment_refs (blob, session_id, created_at) VALUES (?, ?, ?)`);
		const now = new Date().toISOString();
		for (const blob of blobs) insert.run(blob, sessionId, now);
	},

	/** Forget every file a chat used. */
	removeSession(sessionId: string): void {
		getDatabase().prepare(`DELETE FROM attachment_refs WHERE session_id = ?`).run(sessionId);
	},

	/** Every stored file some chat still uses. */
	allBlobs(): Set<string> {
		const rows = getDatabase().prepare(`SELECT DISTINCT blob FROM attachment_refs`).all() as { blob: string }[];
		return new Set(rows.map(row => row.blob));
	}
};

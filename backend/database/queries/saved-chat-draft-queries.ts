import type { SavedChatDraft, SavedChatDraftAttachment } from '$shared/types/chat-composer';
import { getDatabase } from '../index';

interface SavedChatDraftRow {
	id: string;
	session_id: string;
	title: string;
	text: string;
	attachments: string;
	position: number;
	created_at: string;
	updated_at: string;
}

const MAX_SAVED_DRAFTS_PER_SESSION = 100;

function toDraft(row: SavedChatDraftRow): SavedChatDraft {
	let attachments: SavedChatDraftAttachment[] = [];
	try {
		attachments = JSON.parse(row.attachments) as SavedChatDraftAttachment[];
	} catch {
		// A malformed attachment list must not hide the text draft.
	}
	return {
		id: row.id,
		sessionId: row.session_id,
		title: row.title,
		text: row.text,
		attachments,
		position: row.position,
		createdAt: row.created_at,
		updatedAt: row.updated_at
	};
}

export const savedChatDraftQueries = {
	list(sessionId: string): SavedChatDraft[] {
		const rows = getDatabase().prepare(`
			SELECT id, session_id, title, text, attachments, position, created_at, updated_at
			FROM chat_saved_drafts WHERE session_id = ? ORDER BY position ASC, created_at DESC
		`).all(sessionId) as SavedChatDraftRow[];
		return rows.map(toDraft);
	},

	sessionIdsWithDrafts(): string[] {
		return (getDatabase().prepare('SELECT DISTINCT session_id FROM chat_saved_drafts').all() as { session_id: string }[])
			.map((row) => row.session_id);
	},

	attachmentBlobsInUse(): string[] {
		const rows = getDatabase().prepare('SELECT attachments FROM chat_saved_drafts').all() as { attachments: string }[];
		const blobs = new Set<string>();
		for (const row of rows) {
			try {
				const attachments = JSON.parse(row.attachments) as SavedChatDraftAttachment[];
				for (const attachment of attachments) if (attachment.blob) blobs.add(attachment.blob);
			} catch {
				// A malformed attachment list must not hide other saved drafts.
			}
		}
		return [...blobs];
	},

	create(input: {
		sessionId: string;
		title: string;
		text: string;
		attachments: SavedChatDraftAttachment[];
	}): SavedChatDraft {
		const db = getDatabase();
		const create = (): SavedChatDraft => {
			const count = (db.prepare('SELECT COUNT(*) AS count FROM chat_saved_drafts WHERE session_id = ?').get(input.sessionId) as { count: number }).count;
			if (count >= MAX_SAVED_DRAFTS_PER_SESSION) throw new Error(`A chat can keep up to ${MAX_SAVED_DRAFTS_PER_SESSION} saved drafts.`);
			const now = new Date().toISOString();
			const id = crypto.randomUUID();
			db.prepare(`
				UPDATE chat_saved_drafts SET position = position + 1 WHERE session_id = ?
			`).run(input.sessionId);
			db.prepare(`
				INSERT INTO chat_saved_drafts (id, session_id, title, text, attachments, position, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, 0, ?, ?)
			`).run(id, input.sessionId, input.title, input.text, JSON.stringify(input.attachments), now, now);
			const row = db.prepare(`
				SELECT id, session_id, title, text, attachments, position, created_at, updated_at
				FROM chat_saved_drafts WHERE id = ? AND session_id = ?
			`).get(id, input.sessionId) as SavedChatDraftRow;
			return toDraft(row);
		};
		return db.transaction ? db.transaction(create)() : create();
	},

	update(input: {
		id: string;
		sessionId: string;
		title: string;
		text: string;
		attachments: SavedChatDraftAttachment[];
	}): SavedChatDraft | null {
		const db = getDatabase();
		const now = new Date().toISOString();
		const result = db.prepare(`
			UPDATE chat_saved_drafts SET title = ?, text = ?, attachments = ?, updated_at = ?
			WHERE id = ? AND session_id = ?
		`).run(input.title, input.text, JSON.stringify(input.attachments), now, input.id, input.sessionId) as { changes: number };
		if (result.changes === 0) return null;
		const row = db.prepare(`
			SELECT id, session_id, title, text, attachments, position, created_at, updated_at
			FROM chat_saved_drafts WHERE id = ? AND session_id = ?
		`).get(input.id, input.sessionId) as SavedChatDraftRow | null;
		return row ? toDraft(row) : null;
	},

	remove(id: string, sessionId: string): boolean {
		const result = getDatabase().prepare('DELETE FROM chat_saved_drafts WHERE id = ? AND session_id = ?').run(id, sessionId) as { changes: number };
		return result.changes > 0;
	},

	move(id: string, sessionId: string, direction: 'up' | 'down'): boolean {
		const db = getDatabase();
		const ids = (db.prepare(`
			SELECT id FROM chat_saved_drafts WHERE session_id = ? ORDER BY position ASC, created_at DESC
		`).all(sessionId) as { id: string }[]).map((row) => row.id);
		const index = ids.indexOf(id);
		const target = direction === 'up' ? index - 1 : index + 1;
		if (index < 0 || target < 0 || target >= ids.length) return false;
		[ids[index], ids[target]] = [ids[target]!, ids[index]!];
		const reorder = () => {
			const updatePosition = db.prepare('UPDATE chat_saved_drafts SET position = ? WHERE id = ? AND session_id = ?');
			ids.forEach((draftId, position) => updatePosition.run(position, draftId, sessionId));
		};
		if (db.transaction) db.transaction(reorder)();
		else reorder();
		return true;
	}
};

/**
 * Old chats: slim them, or delete them.
 *
 * Most of a chat's weight is not the conversation. Measured on a real instance,
 * 2.5 GB of a 3.4 GB message table was tool output carried on user-type rows
 * (file reads, command output, screenshots), against well under a gigabyte of
 * everything people and models actually wrote. Slimming keeps every message and
 * every word of the conversation and removes the rest:
 *
 *   - tool results and tool inputs longer than SLIM_KEEP_CHARS are cut to their
 *     head, with a note saying how much went
 *   - image and document attachments become a one-line note
 *   - file checkpoints go (the chat can no longer restore files)
 *   - the engine's transcripts go (the chat can no longer be resumed natively;
 *     continuing it replays the conversation to the engine, as switching engine
 *     does)
 *
 * A slimmed chat is marked `slimmed_at`, which also tells the transcript cleanup
 * that its old engine sessions are no longer protected. Writing a new message
 * clears the mark (see sessionQueries.updateOnMessage), so a chat that is picked
 * up again protects its new transcripts as usual.
 */

import { getDatabase } from '$backend/database';
import { snapshotQueries } from '$backend/database/queries';
import type { UnifiedMessage } from '$shared/types/unified';
import { debug } from '$shared/utils/logger';
import { yieldToEventLoop } from './fs-size';
import { collectOrphanBlobs, releaseTranscripts } from './purge';
import { measureSession, reindexSession, type EngineRef } from './session-index';

/** Characters of a long tool result or input kept when slimming. */
export const SLIM_KEEP_CHARS = 2_000;
/** Strings at or below this length are left alone. */
const SLIM_THRESHOLD_CHARS = 4_096;

const DAY_MS = 24 * 60 * 60_000;

function trimmed(text: string): string {
	if (text.length <= SLIM_THRESHOLD_CHARS) return text;
	const removedKb = Math.max(1, Math.round((text.length - SLIM_KEEP_CHARS) / 1024));
	return `${text.slice(0, SLIM_KEEP_CHARS)}\n\n[… ${removedKb} KB removed by Storage cleanup]`;
}

/** Cut every long string inside a tool input, keeping its shape. */
function trimDeep(value: unknown): unknown {
	if (typeof value === 'string') return trimmed(value);
	if (Array.isArray(value)) return value.map(trimDeep);
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, inner]) => [key, trimDeep(inner)]));
	}
	return value;
}

/**
 * A tool result's content in slim form, or null when nothing in it is heavy.
 *
 * Typed as a string, but an engine that returns rich results (Claude's MCP
 * tools, the browser's screenshots) stores the array it got: text items and
 * base64 images. That array is most of what a chat weighs — measured, 1.8 GB of
 * screenshots in one database — and `content.length` of an array is its item
 * count, so the string check alone never slimmed any of it.
 */
function slimToolContent(content: unknown): unknown | null {
	if (typeof content === 'string') return content.length > SLIM_THRESHOLD_CHARS ? trimmed(content) : null;
	if (!Array.isArray(content)) return null;
	let changed = false;
	const items = content.map((item: unknown) => {
		const block = item as { type?: unknown; text?: unknown } | null;
		if (!block || typeof block !== 'object') return item;
		if (block.type === 'text' && typeof block.text === 'string' && block.text.length > SLIM_THRESHOLD_CHARS) {
			changed = true;
			return { ...block, text: trimmed(block.text) };
		}
		if (block.type === 'image' || block.type === 'document') {
			changed = true;
			return { type: 'text', text: `[${block.type === 'image' ? 'Image' : 'Document'} removed by Storage cleanup]` };
		}
		return item;
	});
	return changed ? items : null;
}

/** The slimmed form of a message, or null when nothing in it is heavy. */
export function slimMessage(message: UnifiedMessage): UnifiedMessage | null {
	if (message.type === 'user') {
		let changed = false;
		const content = message.content.map(block => {
			if (block.type === 'tool_result') {
				const slim = slimToolContent(block.content);
				if (slim === null) return block;
				changed = true;
				return { ...block, content: slim as string };
			}
			if (block.type === 'image' || block.type === 'document') {
				changed = true;
				const label = block.type === 'image' ? 'Image' : 'Document';
				const number = block.index ? ` @${block.index}` : '';
				return { type: 'text' as const, text: `[${label}${number}${block.title ? ` "${block.title}"` : ''} removed by Storage cleanup]` };
			}
			return block;
		});
		return changed ? { ...message, content } : null;
	}
	if (message.type === 'assistant') {
		let changed = false;
		const content = message.content.map(block => {
			if (block.type !== 'tool_use') return block;
			const before = JSON.stringify(block.input ?? null);
			if (before.length <= SLIM_THRESHOLD_CHARS) return block;
			changed = true;
			return { ...block, input: trimDeep(block.input) } as typeof block;
		});
		return changed ? { ...message, content } : null;
	}
	return null;
}

export interface SlimResult {
	freedBytes: number;
	messages: number;
}

/** Slim one chat. Its rows are rewritten one at a time, yielding between batches. */
export async function slimSession(sessionId: string): Promise<SlimResult> {
	const db = getDatabase();
	const before = measureSession(sessionId);
	const rows = db.prepare('SELECT id, data FROM messages WHERE session_id = ?').all(sessionId) as { id: string; data: string }[];
	const update = db.prepare('UPDATE messages SET data = ? WHERE id = ?');

	let messages = 0;
	for (let i = 0; i < rows.length; i++) {
		let parsed: UnifiedMessage;
		try {
			parsed = JSON.parse(rows[i].data) as UnifiedMessage;
		} catch {
			continue;
		}
		const slim = slimMessage(parsed);
		if (slim) {
			update.run(JSON.stringify(slim), rows[i].id);
			messages++;
		}
		if (i % 200 === 199) await yieldToEventLoop();
	}

	const snapshots = snapshotQueries.deleteBySessionId(sessionId);
	await collectOrphanBlobs(snapshotQueries.collectBlobHashes(snapshots));

	db.prepare('UPDATE chat_sessions SET slimmed_at = ?1, file_history_cleared_at = ?1 WHERE id = ?2').run(new Date().toISOString(), sessionId);
	reindexSession(sessionId);
	const after = measureSession(sessionId);
	if (before.refs.length > 0) await releaseTranscripts(before.refs as EngineRef[]);

	return { freedBytes: Math.max(0, before.bytes - after.bytes), messages };
}

/**
 * Chats a "delete/slim old chats" action may touch: no activity for
 * `olderThanDays`, not streaming, and none of the chats something else points
 * at — a project's open chat, a chat app's current conversation, a chat linked
 * to an issue or pull request — nor one the user pinned.
 */
export function selectOldChats(options: {
	olderThanDays: number;
	projectId?: string | null;
	excludeSlimmed?: boolean;
	active: Set<string>;
}): ChatCandidate[] {
	const cutoff = new Date(Date.now() - options.olderThanDays * DAY_MS).toISOString();
	const db = getDatabase();
	const rows = db.prepare(`
		SELECT cs.id, cs.project_id, COALESCE(i.bytes, 0) AS bytes
		FROM chat_sessions cs
		LEFT JOIN storage_session_index i ON i.session_id = cs.id
		WHERE COALESCE(cs.last_message_at, cs.started_at) < ?
		  AND cs.pinned_at IS NULL
		  AND (? IS NULL OR cs.project_id = ?)
		  AND (? = 0 OR cs.slimmed_at IS NULL)
		  AND cs.id NOT IN (SELECT current_session_id FROM workspace_projects WHERE current_session_id IS NOT NULL)
		  AND cs.id NOT IN (SELECT active_session_id FROM channel_links WHERE active_session_id IS NOT NULL)
		  AND cs.id NOT IN (SELECT session_id FROM git_hosting_item_links WHERE session_id IS NOT NULL)
	`).all(
		cutoff,
		options.projectId ?? null, options.projectId ?? null,
		options.excludeSlimmed ? 1 : 0
	) as { id: string; project_id: string; bytes: number }[];
	return rows
		.filter(row => !options.active.has(row.id))
		.map(row => ({ id: row.id, projectId: row.project_id, bytes: row.bytes }));
}

/** Chats a cleanup may touch, with what the index measured for them. */
export interface ChatCandidate {
	id: string;
	projectId: string;
	bytes: number;
}

/** Chats no older than this are never "empty" — one may have just been opened. */
export const EMPTY_CHAT_GRACE_MS = DAY_MS;

/**
 * Chats with no message at all, started more than a day ago, that nothing
 * points at and nobody is writing in. "New chat" and opening a project create
 * a chat row before anything is said in it; on one machine 860 of 4,104 chats
 * were such rows. They weigh little, but they are most of the count.
 */
export function selectEmptyChats(options: {
	active: Set<string>;
	pendingInput: Set<string>;
	projectId?: string | null;
	now?: number;
}): ChatCandidate[] {
	const cutoff = new Date((options.now ?? Date.now()) - EMPTY_CHAT_GRACE_MS).toISOString();
	const rows = getDatabase().prepare(`
		SELECT cs.id, cs.project_id
		FROM chat_sessions cs
		WHERE COALESCE(cs.message_count, 0) = 0
		  AND cs.last_message_at IS NULL
		  AND cs.pinned_at IS NULL
		  AND cs.started_at < ?
		  AND (? IS NULL OR cs.project_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = cs.id)
		  AND cs.id NOT IN (SELECT current_session_id FROM workspace_projects WHERE current_session_id IS NOT NULL)
		  AND cs.id NOT IN (SELECT active_session_id FROM channel_links WHERE active_session_id IS NOT NULL)
		  AND cs.id NOT IN (SELECT session_id FROM git_hosting_item_links WHERE session_id IS NOT NULL)
		  AND NOT EXISTS (SELECT 1 FROM channel_messages c WHERE c.chat_session_id = cs.id)
		  AND NOT EXISTS (SELECT 1 FROM agent_processes a WHERE a.session_id = cs.id)
		  AND NOT EXISTS (SELECT 1 FROM session_relationships r WHERE r.parent_session_id = cs.id OR r.child_session_id = cs.id)
	`).all(cutoff, options.projectId ?? null, options.projectId ?? null) as { id: string; project_id: string }[];
	return rows
		.filter(row => !options.active.has(row.id) && !options.pendingInput.has(row.id))
		.map(row => ({ id: row.id, projectId: row.project_id, bytes: 0 }));
}

/**
 * Every chat of a project, or of every project — for "delete all chats". Only
 * running chats are kept: the user asked for all of them, including the one a
 * project has open.
 */
export function selectAllChats(options: { projectId?: string | null; active: Set<string> }): ChatCandidate[] {
	const rows = getDatabase().prepare(`
		SELECT cs.id, cs.project_id, COALESCE(i.bytes, 0) AS bytes
		FROM chat_sessions cs
		LEFT JOIN storage_session_index i ON i.session_id = cs.id
		WHERE (? IS NULL OR cs.project_id = ?)
	`).all(options.projectId ?? null, options.projectId ?? null) as { id: string; project_id: string; bytes: number }[];
	return rows
		.filter(row => !options.active.has(row.id))
		.map(row => ({ id: row.id, projectId: row.project_id, bytes: row.bytes }));
}

/** Exactly the chats named, those that exist and are not running. */
export function selectNamedChats(ids: string[], options: { active: Set<string>; excludeSlimmed?: boolean }): ChatCandidate[] {
	if (ids.length === 0) return [];
	const select = getDatabase().prepare(`
		SELECT cs.id, cs.project_id, cs.slimmed_at, COALESCE(i.bytes, 0) AS bytes
		FROM chat_sessions cs
		LEFT JOIN storage_session_index i ON i.session_id = cs.id
		WHERE cs.id = ?
	`);
	const found: ChatCandidate[] = [];
	for (const id of new Set(ids)) {
		const row = select.get(id) as { id: string; project_id: string; slimmed_at: string | null; bytes: number } | null;
		if (!row || options.active.has(row.id)) continue;
		if (options.excludeSlimmed && row.slimmed_at) continue;
		found.push({ id: row.id, projectId: row.project_id, bytes: row.bytes });
	}
	return found;
}

/** A project's chats, heaviest first, as Storage lists them. */
export function largestChats(projectId: string, active: Set<string>, limit = 50): import('$shared/types/storage').StorageChatEntry[] {
	const rows = getDatabase().prepare(`
		SELECT cs.id, cs.title, cs.slimmed_at, COALESCE(cs.message_count, 0) AS message_count,
			COALESCE(cs.last_message_at, cs.started_at) AS activity, COALESCE(i.bytes, 0) AS bytes
		FROM chat_sessions cs
		LEFT JOIN storage_session_index i ON i.session_id = cs.id
		WHERE cs.project_id = ?
		ORDER BY bytes DESC, activity DESC
		LIMIT ?
	`).all(projectId, limit) as {
		id: string; title: string | null; slimmed_at: string | null; message_count: number; activity: string; bytes: number;
	}[];
	return rows.map(row => ({
		id: row.id,
		title: row.title,
		bytes: row.bytes,
		messageCount: row.message_count,
		lastActivityAt: row.activity,
		slimmed: !!row.slimmed_at,
		running: active.has(row.id)
	}));
}

/** What slimming a chat would free, estimated from its size without rewriting it. */
export function estimateSlimBytes(bytes: number): number {
	// Measured ratio of heavy payload to message bytes (2.5 of 3.4 GB). An
	// estimate only; the result reports what was actually freed.
	return Math.round(bytes * 0.7);
}

export function logSlimmed(sessionId: string, result: SlimResult): void {
	debug.log('storage', `Slimmed chat ${sessionId}: ${result.messages} message(s), ${result.freedBytes} bytes`);
}

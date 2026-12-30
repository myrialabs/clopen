import { getDatabase } from '../index';
import type { ChatSession, Branch, DatabaseMessage } from '$shared/types/database/schema';
import { loadMessage } from '$shared/utils/message-formatter';
import { extractMessageText } from '../../snapshot/helpers';
import { debug } from '$shared/utils/logger';
import { looseWords, phraseWords } from '$shared/utils/text-search';
import { removeSessionsFts } from './message-queries';
import { fileHistoryQueries } from './file-history-queries';

/** ChatSession plus an optional FTS snippet, set only for message-content matches. */
export interface SessionSearchResult extends ChatSession {
	/** Snippet with char(1)/char(2) markers wrapping the matched text. */
	matchSnippet?: string;
	/** The message the snippet is from. */
	matchMessageId?: string;
}

/** Words between the first and last of a loose match: about a paragraph. */
const LOOSE_WORDS_WITHIN = 30;

/** The message of a session that best matches a search within its project. */
export interface SessionContentMatch {
	sessionId: string;
	messageId: string;
	snippet: string;
	/** What was typed is there as typed, not only its words apart. */
	exact: boolean;
}

export const sessionQueries = {
	getAll(): ChatSession[] {
		const db = getDatabase();
		return db.prepare(`
			SELECT * FROM chat_sessions 
			ORDER BY started_at DESC
		`).all() as ChatSession[];
	},

	getByProjectId(projectId: string): ChatSession[] {
		const db = getDatabase();
		return db.prepare(`
			SELECT * FROM chat_sessions 
			WHERE project_id = ? 
			ORDER BY started_at DESC
		`).all(projectId) as ChatSession[];
	},

	getById(id: string): ChatSession | null {
		const db = getDatabase();
		return db.prepare(`
			SELECT * FROM chat_sessions WHERE id = ?
		`).get(id) as ChatSession | null;
	},

	create(session: Omit<ChatSession, 'id'>): ChatSession {
		const db = getDatabase();
		const id = crypto.randomUUID();
		const newSession = { id, ...session };

		db.prepare(`
			INSERT INTO chat_sessions (id, project_id, title, engine, head_session_id, head_message_id, started_at, ended_at, worktree_id)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			id,
			session.project_id,
			session.title || null,
			session.engine || 'claude-code',
			session.head_session_id || null,
			session.head_message_id || null,
			session.started_at,
			session.ended_at || null,
			session.worktree_id || null
		);

		return newSession;
	},

	/** Name a session by hand. From here on its messages leave the title alone. */
	rename(id: string, title: string): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET title = ?, title_is_custom = 1
			WHERE id = ?
		`).run(title, id);
	},

	/** Drop the user's name for a session: its messages set the title again. */
	resetTitle(id: string, title: string | null): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET title = ?, title_is_custom = 0
			WHERE id = ?
		`).run(title, id);
	},

	/** Pin or unpin a session. Pinning one that is already pinned keeps its date. */
	setPinned(id: string, pinned: boolean): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET pinned_at = CASE WHEN ? = 1 THEN COALESCE(pinned_at, ?) ELSE NULL END
			WHERE id = ?
		`).run(pinned ? 1 : 0, new Date().toISOString(), id);
	},

	updateSessionId(id: string, sessionId: string): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET head_session_id = ?
			WHERE id = ?
		`).run(sessionId, id);
	},

	clearSessionId(id: string): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET head_session_id = NULL
			WHERE id = ?
		`).run(id);
	},

	updateEngineModel(id: string, engine: string, provider: string, modelId: string, modelName: string): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET engine = ?, provider = ?, model_id = ?, model_name = ?
			WHERE id = ?
		`).run(engine, provider, modelId, modelName, id);
	},

	/** Persist the reasoning/thinking level for a session (NULL clears → engine default). */
	updateReasoning(id: string, reasoningEffort: string | null): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET reasoning_effort = ?
			WHERE id = ?
		`).run(reasoningEffort, id);
	},

	/** Persist the active profile for a session (NULL clears it). */
	/** Bind a session to a worktree; null puts it back on the main project tree. */
	setWorktree(id: string, worktreeId: string | null): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions SET worktree_id = ? WHERE id = ?
		`).run(worktreeId, id);
	},

	updateProfile(id: string, profileId: number | null): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET profile_id = ?
			WHERE id = ?
		`).run(profileId, id);
	},

	updateAccountId(id: string, accountId: number | null): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET account_id = ?
			WHERE id = ?
		`).run(accountId, id);
	},

	updateAccount(id: string, accountId: number | null, accountName: string | null): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET account_id = ?, account_name = ?
			WHERE id = ?
		`).run(accountId, accountName, id);
	},

	/**
	 * Update session metadata after a message is saved.
	 * Increments counts, updates timestamps, and HEAD content snapshot.
	 */
	updateOnMessage(id: string, opts: {
		messageType: string;
		timestamp: string;
		headTitle?: string | null;
		headSummary?: string | null;
		isFirstUserMessage?: boolean;
		title?: string;
	}): void {
		const db = getDatabase();
		const sets: string[] = [
			'message_count = COALESCE(message_count, 0) + 1',
			'last_message_at = ?',
			// A slimmed chat that is picked up again is a live chat: its new engine
			// transcripts must be protected like any other (see storage/chats.ts).
			'slimmed_at = NULL',
		];
		const params: (string | number | null)[] = [opts.timestamp];

		if (opts.messageType === 'user') {
			sets.push('user_count = COALESCE(user_count, 0) + 1');
		}


		if (opts.headTitle !== undefined) {
			sets.push('head_title = ?');
			params.push(opts.headTitle ?? null);
		}
		if (opts.headSummary !== undefined) {
			sets.push('head_summary = ?');
			params.push(opts.headSummary ?? null);
		}

		// Auto-set title from first user message. "First" also happens again
		// after a restore to the start, where a name the user chose must stay.
		if (opts.isFirstUserMessage && opts.title) {
			sets.push('title = CASE WHEN title_is_custom = 1 THEN title ELSE ? END');
			params.push(opts.title);
		}

		params.push(id);
		db.prepare(`UPDATE chat_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
	},

	/**
	 * Re-derive HEAD content snapshot from the HEAD chain.
	 * Called after undo/redo/restore when HEAD changes.
	 */
	updateHeadSnapshot(id: string, headTitle: string | null, headSummary: string | null): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET head_title = ?, head_summary = ?
			WHERE id = ?
		`).run(headTitle, headSummary, id);
	},

	/**
	 * Re-derive HEAD snapshot by walking the HEAD chain.
	 * Called after undo/redo/restore when HEAD changes.
	 */
	rederiveHeadSnapshot(sessionId: string): void {
		const db = getDatabase();
		const session = db.prepare('SELECT head_message_id FROM chat_sessions WHERE id = ?')
			.get(sessionId) as { head_message_id: string | null } | null;

		if (!session?.head_message_id) {
			// HEAD cleared (initial state) — clear snapshot
			this.updateHeadSnapshot(sessionId, null, null);
			return;
		}

		// Build lookup for HEAD chain walk
		const allMsgs = db.prepare(
			'SELECT id, data, parent_message_id FROM messages WHERE session_id = ?'
		).all(sessionId) as DatabaseMessage[];
		const msgLookup = new Map(allMsgs.map(m => [m.id, m]));

		let headTitle: string | null = null;
		let headSummary: string | null = null;
		let walkId: string | null = session.head_message_id;

		while (walkId) {
			const row = msgLookup.get(walkId);
			if (!row) break;

			const msg = loadMessage(row);

			if (!headSummary && msg.type === 'assistant') {
				const text = extractMessageText(msg);
				const clean = text.replace(/```[\s\S]*?```/g, '').trim();
				if (clean) {
					headSummary = clean.slice(0, 200) + (clean.length > 200 ? '...' : '');
				}
			}
			if (!headTitle && msg.type === 'user') {
				const text = extractMessageText(msg).trim();
				if (text) {
					headTitle = text.slice(0, 80) + (text.length > 80 ? '...' : '');
				}
			}

			if (headTitle && headSummary) break;
			walkId = row.parent_message_id || null;
		}

		this.updateHeadSnapshot(sessionId, headTitle, headSummary);
	},

	/**
	 * Search sessions by message content within a single project, via the
	 * messages_fts index (fast index lookup, not a raw LIKE table scan).
	 * Returns one result per matching session with a highlighted snippet
	 * showing where the match occurred, ordered by relevance. Backs the
	 * History/Sessions modal's deep search.
	 */
	searchByMessageContent(projectId: string, query: string, limit: number = 20): SessionContentMatch[] {
		const db = getDatabase();
		// Keep only the best (first, since ordered by rank) match per session.
		const results = new Map<string, SessionContentMatch>();
		try {
			const statement = db.prepare(`
				SELECT fts.session_id AS session_id, fts.message_id AS message_id,
				       snippet(messages_fts, 3, char(1), char(2), '…', 12) AS snippet
				FROM messages_fts fts
				WHERE fts.project_id = ? AND fts.text MATCH ?
				ORDER BY rank
				LIMIT ?
			`);
			for (const { match, exact } of this.buildFtsQueries(query)) {
				if (results.size > 0) break;
				const rows = statement.all(projectId, match, limit * 3) as { session_id: string; message_id: string; snippet: string }[];
				for (const row of rows) {
					if (results.size >= limit) break;
					if (results.has(row.session_id)) continue;
					results.set(row.session_id, { sessionId: row.session_id, messageId: row.message_id, snippet: row.snippet, exact });
				}
			}
			return [...results.values()];
		} catch (err) {
			debug.warn('database', 'FTS content search failed for project scope:', err);
			return [];
		}
	},

	/**
	 * Turn free-typed text into safe FTS5 MATCH queries, best first: the words
	 * as one phrase, then every word in any order but close together. The second
	 * is only for when the first finds nothing: next to messages that say what
	 * was typed, those that happen to have its words are noise. Close together,
	 * because a long message has most words somewhere.
	 *
	 * Text is cut into words the way the index does (`chat.service` is two) and
	 * always quoted, so raw input is never FTS5 syntax. Only the last word may be
	 * the start of one, as it is still being typed: a "1" before it is not a "10".
	 */
	buildFtsQueries(raw: string): { match: string; exact: boolean }[] {
		const phrase = phraseWords(raw);
		if (phrase.length === 0) return [];
		const queries = [{ match: `"${phrase.join(' ')}" *`, exact: true }];
		if (phrase.length > 1) {
			const words = looseWords(raw).map(({ word, open }) => `"${word}"${open ? ' *' : ''}`);
			queries.push({ match: `NEAR(${words.join(' ')}, ${LOOSE_WORDS_WITHIN})`, exact: false });
		}
		return queries;
	},

	/**
	 * Search sessions across every project in the workspace list.
	 * Two passes, merged: cheap metadata match (title/head_title/head_summary)
	 * plus an FTS5 index lookup over message content — the latter also returns
	 * a highlighted snippet (wrapped in ... markers) showing where
	 * the match occurred. Backs the global Command Palette session search.
	 */
	searchGlobal(query: string, limit: number = 20): SessionSearchResult[] {
		const db = getDatabase();
		const trimmed = query.trim();
		if (!trimmed) return [];

		const results = new Map<string, SessionSearchResult>();

		// Pass 1: metadata match — cheap, exact substring, no snippet needed.
		const like = `%${trimmed}%`;
		const metaRows = db.prepare(`
			SELECT * FROM chat_sessions cs
			WHERE cs.project_id IN (SELECT project_id FROM workspace_projects)
			  AND (cs.title LIKE ? OR cs.head_title LIKE ? OR cs.head_summary LIKE ?)
			ORDER BY cs.pinned_at IS NULL, COALESCE(cs.last_message_at, cs.started_at) DESC
			LIMIT ?
		`).all(like, like, like, limit) as ChatSession[];
		for (const row of metaRows) {
			results.set(row.id, row);
		}

		// Pass 2: message content match via FTS5 — fast index lookup with snippet.
		try {
			const statement = db.prepare(`
				SELECT cs.*, snippet(messages_fts, 3, char(1), char(2), '…', 12) AS match_snippet,
				       fts.message_id AS match_message_id
				FROM messages_fts fts
				INNER JOIN chat_sessions cs ON cs.id = fts.session_id
				WHERE fts.project_id IN (SELECT project_id FROM workspace_projects)
				  AND fts.text MATCH ?
				ORDER BY rank
				LIMIT ?
			`);
			for (const { match, exact } of this.buildFtsQueries(trimmed)) {
				if (!exact && results.size > 0) break;
				const contentRows = statement.all(match, limit * 2) as (ChatSession & { match_snippet: string; match_message_id: string })[];
				for (const row of contentRows) {
					// Ordered by rank: the first row of a session is its best match. A
					// session found by its title gets the message to open at as well.
					if (results.get(row.id)?.matchMessageId) continue;
					const { match_snippet, match_message_id, ...session } = row;
					results.set(row.id, { ...session, matchSnippet: match_snippet, matchMessageId: match_message_id });
				}
			}
		} catch (err) {
			debug.warn('database', 'FTS content search failed, falling back to metadata-only results:', err);
		}

		return Array.from(results.values())
			.sort((a, b) => {
				const pinOrder = Number(Boolean(b.pinned_at)) - Number(Boolean(a.pinned_at));
				if (pinOrder !== 0) return pinOrder;
				const aTime = a.last_message_at || a.started_at;
				const bTime = b.last_message_at || b.started_at;
				return new Date(bTime).getTime() - new Date(aTime).getTime();
			})
			.slice(0, limit);
	},

	end(id: string): void {
		const db = getDatabase();
		const now = new Date().toISOString();
		db.prepare(`
			UPDATE chat_sessions
			SET ended_at = ?
			WHERE id = ?
		`).run(now, id);
	},

	/**
	 * Reactivate a session (clear ended_at).
	 * Does NOT end other sessions — multiple sessions can be active in parallel.
	 */
	reactivate(id: string): void {
		const db = getDatabase();

		const session = this.getById(id);
		if (!session) {
			throw new Error('Session not found');
		}

		// Clear ended_at for the target session (reactivate it)
		db.prepare(`
			UPDATE chat_sessions
			SET ended_at = NULL
			WHERE id = ?
		`).run(id);
	},

	delete(id: string): void {
		const db = getDatabase();
		// Delete all related data
		db.prepare('DELETE FROM branches WHERE session_id = ?').run(id);
		db.prepare('DELETE FROM message_snapshots WHERE session_id = ?').run(id);
		fileHistoryQueries.removeSession(id);
		db.prepare('DELETE FROM session_relationships WHERE parent_session_id = ? OR child_session_id = ?').run(id, id);
		db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
		removeSessionsFts('?', id);
		db.prepare('DELETE FROM unread_sessions WHERE session_id = ?').run(id);
		// Clear current_session_id references in workspace_projects
		db.prepare('UPDATE workspace_projects SET current_session_id = NULL WHERE current_session_id = ?').run(id);
		db.prepare('DELETE FROM chat_sessions WHERE id = ?').run(id);
	},

	/**
	 * Delete all sessions for a project and their related data.
	 * Returns the list of deleted session IDs.
	 */
	deleteAllByProjectId(projectId: string): string[] {
		const db = getDatabase();
		const sessions = db.prepare('SELECT id FROM chat_sessions WHERE project_id = ?')
			.all(projectId) as { id: string }[];
		const sessionIds = sessions.map(s => s.id);

		if (sessionIds.length === 0) return [];

		// Delete all related data for the project's sessions
		db.prepare('DELETE FROM branches WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
		db.prepare('DELETE FROM message_snapshots WHERE project_id = ?').run(projectId);
		fileHistoryQueries.removeProject(projectId);
		db.prepare(`
			DELETE FROM session_relationships
			WHERE parent_session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)
			   OR child_session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)
		`).run(projectId, projectId);
		db.prepare('DELETE FROM messages WHERE session_id IN (SELECT id FROM chat_sessions WHERE project_id = ?)').run(projectId);
		removeSessionsFts('SELECT id FROM chat_sessions WHERE project_id = ?', projectId);
		db.prepare('DELETE FROM unread_sessions WHERE project_id = ?').run(projectId);
		// Clear current_session_id references in workspace_projects for this project
		db.prepare('UPDATE workspace_projects SET current_session_id = NULL WHERE project_id = ?').run(projectId);
		db.prepare('DELETE FROM chat_sessions WHERE project_id = ?').run(projectId);

		return sessionIds;
	},

	/**
	 * Get the active shared session for a project
	 * Returns the most recent session that hasn't ended
	 */
	/**
	 * Most recent active session, optionally restricted to one worktree.
	 * `worktreeId` undefined means "any"; null means "the main tree only".
	 */
	getActiveSessionForProject(projectId: string, worktreeId?: string | null): ChatSession | null {
		const db = getDatabase();

		if (worktreeId === undefined) {
			return db.prepare(`
				SELECT * FROM chat_sessions
				WHERE project_id = ? AND ended_at IS NULL
				ORDER BY started_at DESC
				LIMIT 1
			`).get(projectId) as ChatSession | null;
		}

		if (worktreeId === null) {
			return db.prepare(`
				SELECT * FROM chat_sessions
				WHERE project_id = ? AND ended_at IS NULL AND worktree_id IS NULL
				ORDER BY started_at DESC
				LIMIT 1
			`).get(projectId) as ChatSession | null;
		}

		return db.prepare(`
			SELECT * FROM chat_sessions
			WHERE project_id = ? AND ended_at IS NULL AND worktree_id = ?
			ORDER BY started_at DESC
			LIMIT 1
		`).get(projectId, worktreeId) as ChatSession | null;
	},

	/**
	 * Get all active (non-ended) sessions for a project.
	 * Supports parallel multi-session workflow.
	 */
	getActiveSessionsForProject(projectId: string): ChatSession[] {
		const db = getDatabase();
		return db.prepare(`
			SELECT * FROM chat_sessions
			WHERE project_id = ? AND ended_at IS NULL
			ORDER BY started_at DESC
		`).all(projectId) as ChatSession[];
	},

	/**
	 * Get or create a shared session for a project.
	 * When forceNew=true, creates a new session WITHOUT ending existing ones
	 * (multiple sessions can be active in parallel).
	 */
	getOrCreateSharedSession(
		projectId: string,
		projectName: string,
		forceNew: boolean = false,
		worktreeId: string | null = null
	): ChatSession {
		if (!forceNew) {
			// Reuse only within the same tree — a session bound to a worktree is
			// not a substitute for one on main, and vice versa.
			const activeSession = this.getActiveSessionForProject(projectId, worktreeId);
			if (activeSession) {
				return activeSession;
			}
		}

		// Create a new session (existing sessions stay active)
		const now = new Date().toISOString();
		return this.create({
			project_id: projectId,
			title: `Shared Chat - ${projectName} (${new Date().toLocaleString()})`,
			started_at: now,
			ended_at: undefined,
			head_session_id: undefined,
			worktree_id: worktreeId
		});
	},

	// ==================== GIT-LIKE BRANCH OPERATIONS ====================

	/**
	 * Update the current HEAD pointer of a session
	 * This is like "git checkout" - moves HEAD to a different commit
	 */
	updateHead(sessionId: string, messageId: string): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET head_message_id = ?
			WHERE id = ?
		`).run(messageId, sessionId);
	},

	/**
	 * Clear the HEAD pointer (set to NULL).
	 * Used when restoring to the initial state (before any messages).
	 */
	clearHead(sessionId: string): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE chat_sessions
			SET head_message_id = NULL
			WHERE id = ?
		`).run(sessionId);
	},

	/**
	 * Get current HEAD message ID for a session
	 */
	getHead(sessionId: string): string | null {
		const db = getDatabase();
		const session = db.prepare(`
			SELECT head_message_id FROM chat_sessions WHERE id = ?
		`).get(sessionId) as { head_message_id: string | null } | null;

		return session?.head_message_id || null;
	},

	/**
	 * Save a branch (creates a named pointer to a message)
	 */
	saveBranch(sessionId: string, branchName: string, headMessageId: string): Branch {
		const db = getDatabase();
		const id = crypto.randomUUID();
		const now = new Date().toISOString();

		const branch: Branch = {
			id,
			session_id: sessionId,
			branch_name: branchName,
			head_message_id: headMessageId,
			created_at: now
		};

		db.prepare(`
			INSERT INTO branches (id, session_id, branch_name, head_message_id, created_at)
			VALUES (?, ?, ?, ?, ?)
		`).run(id, sessionId, branchName, headMessageId, now);

		return branch;
	},

	/**
	 * Get branch HEAD by branch name
	 */
	getBranchHead(sessionId: string, branchName: string): string | null {
		const db = getDatabase();
		const branch = db.prepare(`
			SELECT head_message_id FROM branches
			WHERE session_id = ? AND branch_name = ?
		`).get(sessionId, branchName) as { head_message_id: string } | null;

		return branch?.head_message_id || null;
	},

	/**
	 * Get all branches for a session
	 */
	getAllBranches(sessionId: string): Branch[] {
		const db = getDatabase();
		return db.prepare(`
			SELECT * FROM branches
			WHERE session_id = ?
			ORDER BY created_at DESC
		`).all(sessionId) as Branch[];
	},

	/**
	 * Delete a branch
	 */
	deleteBranch(branchId: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM branches WHERE id = ?').run(branchId);
	},

	/**
	 * Update branch HEAD (when branch grows with new commits)
	 */
	updateBranchHead(sessionId: string, branchName: string, newHeadMessageId: string): void {
		const db = getDatabase();
		db.prepare(`
			UPDATE branches
			SET head_message_id = ?
			WHERE session_id = ? AND branch_name = ?
		`).run(newHeadMessageId, sessionId, branchName);
	},

	// ==================== UNREAD SESSION TRACKING ====================

	markUnread(sessionId: string, projectId: string): void {
		const db = getDatabase();
		const now = new Date().toISOString();
		db.prepare(`
			INSERT OR IGNORE INTO unread_sessions (session_id, project_id, marked_at)
			VALUES (?, ?, ?)
		`).run(sessionId, projectId, now);
	},

	markRead(sessionId: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM unread_sessions WHERE session_id = ?').run(sessionId);
	},

	/** Mark every unread session in a project as read. */
	markAllRead(projectId: string): void {
		const db = getDatabase();
		db.prepare('DELETE FROM unread_sessions WHERE project_id = ?').run(projectId);
	},

	/** Unread sessions within a project. */
	getUnreadSessions(projectId: string): { session_id: string; project_id: string }[] {
		const db = getDatabase();
		return db.prepare(`
			SELECT session_id, project_id FROM unread_sessions WHERE project_id = ?
		`).all(projectId) as { session_id: string; project_id: string }[];
	}
};

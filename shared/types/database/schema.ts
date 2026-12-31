/**
 * Database-specific types
 */

import type { EngineType } from '../unified';

// Core database entities moved from core folder
export interface Project {
	id: string;
	name: string;
	path: string;
	created_at: string;
	last_opened_at: string;
	default_profile_id?: number | null; // Shared per-project default Profile (null = none)
	/**
	 * `home` is the workspace for chatting with no project selected — one per
	 * install, never deleted. Everything else is `project`.
	 */
	kind?: ProjectKind;
	/**
	 * The folder is no longer at `path` (moved or deleted outside Clopen).
	 * Worked out when the project is sent to a client, never stored.
	 */
	missing?: boolean;
}

export type ProjectKind = 'project' | 'home';

/** Isolation status of a worktree copy. */
export type WorktreeStatus = 'active' | 'applied' | 'archived';

/** How the worktree directory was materialised from the main tree. */
export type WorktreeCloneMode = 'reflink' | 'copy';

/**
 * An isolated copy of a project that sessions can run in. `base_tree` is the
 * merge base — a JSON TreeMap of the main tree at clone time.
 */
export interface Worktree {
	id: string;
	project_id: string;
	name: string;
	slug: string;
	path: string;
	status: WorktreeStatus;
	clone_mode: WorktreeCloneMode;
	base_tree: string;
	created_by?: string | null;
	created_at: string;
	last_opened_at?: string | null;
	last_applied_at?: string | null;
}

export interface ChatSession {
	// ── Identity ──
	id: string;
	project_id: string;
	started_at: string;
	ended_at?: string;

	// ── Session preferences (user-selected, persist across HEAD changes) ──
	title?: string; // Conversation title — auto-set from first user message, editable
	title_is_custom?: number; // 1 once the user named the session: messages no longer set its title
	pinned_at?: string | null; // When the session was pinned (null = not pinned)
	engine?: EngineType; // AI engine used for this session
	provider?: string; // Provider slug (e.g., 'anthropic', 'openai', 'opencode')
	model_id?: string; // Model identifier (e.g., 'sonnet', 'gpt-5.2')
	model_name?: string; // Display name (e.g., 'Sonnet 4.6', 'GPT-5.2')
	account_id?: number; // Engine account used for this session
	account_name?: string; // Display name of the selected account
	profile_id?: number | null; // Active Profile bundle for this session (null = use project default / none)
	reasoning_effort?: string | null; // Reasoning/thinking level token (native per engine; null = engine default)
	worktree_id?: string | null; // Isolated worktree this session runs in (null = main project tree)
	file_history_cleared_at?: string | null; // Set once Storage cleanup removed the chat's file records; turns before it can't be undone on disk
	slimmed_at?: string | null; // Set by Storage cleanup: heavy payloads, checkpoints and engine transcripts removed

	// ── HEAD state (re-derived when HEAD changes: undo/redo/restore/branch) ──
	head_message_id?: string; // Git-like HEAD pointer to current branch tip
	head_session_id?: string; // Engine-issued session ID for resume (aligns with MessageBase.sessionId)
	head_title?: string; // Last user message text at HEAD (truncated)
	head_summary?: string; // Last assistant response text at HEAD (truncated)

	// ── Activity tracking (updated on each message) ──
	message_count?: number; // Total messages (all types)
	user_count?: number; // User messages only
	last_message_at?: string; // Timestamp of the latest message
}

export interface Settings {
	key: string;
	value: string;
	updated_at: string;
}


/**
 * Database Message interface.
 *
 * `data` (JSON blob of UnifiedMessage) is the **single source of truth**.
 * The other columns are **indexed projections** of fields inside the JSON,
 * kept in sync at write-time for SQL performance (WHERE, ORDER BY, graph traversal).
 */
export interface DatabaseMessage {
	/** Primary key — projection of data.messageId */
	id: string;
	/** Projection of data.sessionId — used in WHERE filters */
	session_id: string;
	/** Projection of data.createdAt — used in ORDER BY and range queries */
	created_at: string;
	/** Serialized UnifiedMessage JSON — the canonical source of truth */
	data: string;
	/** Projection of data.parent.messageId — used in graph traversal (getPathToRoot, getChildren) */
	parent_message_id?: string | null;
	is_deleted?: number;
	branch_id?: string | null;
}

/**
 * Database-specific Setting interface
 * Different from core Settings which might have different structure
 */
export interface Setting {
	key: string;
	value: string;
	updated_at: string;
}

/**
 * Message Snapshot for time travel feature
 * Supports both full snapshots and delta (incremental) snapshots
 */
export interface MessageSnapshot {
	id: string;
	message_id: string;
	session_id: string;
	project_id: string;
	files_snapshot: string; // JSON string of {[filepath]: fileContent} (legacy) or '{}' (blob-store format)
	project_metadata?: string; // JSON string with project metadata
	created_at: string;
	snapshot_type?: 'full' | 'delta'; // Type of snapshot (default: 'full')
	parent_snapshot_id?: string; // Reference to parent snapshot (for delta snapshots)
	delta_changes?: string; // JSON string of delta changes (legacy: full content, blob-store: hash references)
	// File change statistics (git-like)
	files_changed?: number; // Number of files changed
	insertions?: number; // Number of lines inserted
	deletions?: number; // Number of lines deleted
	// Soft delete and branch support for undo/redo
	is_deleted?: number; // 0 = active, 1 = soft deleted
	branch_id?: string | null; // Branch identifier for multi-branch redo
	// Blob store format (new): tree hash for content-addressable storage
	tree_hash?: string | null; // When set, snapshot uses blob store (files in ~/.clopen/snapshots/)
	// Session-scoped changes: { filepath: { oldHash, newHash } }
	session_changes?: string | null; // JSON string of SessionScopedChanges
}

/**
 * Session-scoped file change entry for a single file
 */
export interface SessionFileChange {
	oldHash: string; // Hash of file content before change
	newHash: string; // Hash of file content after change
	/**
	 * Nothing shows this chat's AI made the change: it happened while none of
	 * its tools ran, or while another chat's did too. An undo asks about it.
	 */
	unsure?: true;
	/** What the file was and is, when that is more than a plain file (see backend/snapshot/file-entry.ts). */
	oldMode?: FileMode;
	newMode?: FileMode;
}

/** A symbolic link, or a file's permission bits. */
export type FileMode = number | 'link';

/**
 * Session-scoped changes map: filepath → { oldHash, newHash }
 * Used for session-scoped restore and conflict detection
 */
export interface SessionScopedChanges {
	[filepath: string]: SessionFileChange;
}

/**
 * Delta changes structure for incremental snapshots
 */
export interface DeltaChanges {
	added: { [filepath: string]: string }; // New files
	modified: { [filepath: string]: string }; // Changed files with new content
	deleted: string[]; // Deleted file paths
}

/**
 * Session Relationship for tracking session branching
 */
export interface SessionRelationship {
	id: string;
	parent_session_id: string;
	child_session_id: string;
	branched_from_message_id?: string;
	created_at: string;
}

/**
 * Branch tracking for git-like version control
 * Each branch has a name and points to a HEAD message
 */
export interface Branch {
	id: string;
	session_id: string;
	branch_name: string; // Human-readable branch name (e.g., "version_1", "version_2")
	head_message_id: string; // Points to the tip of this branch
	created_at: string;
}

/**
 * db-client query history row (raw SQLite shape).
 * Mirrors columns in `db_client_query_history` (migration 031).
 */
export interface DBDbClientQueryHistoryRow {
	id: string;
	connection_id: string;
	user_id: string | null;
	query: string;
	duration_ms: number | null;
	row_count: number | null;
	status: 'success' | 'error';
	error: string | null;
	executed_at: string;
}

/**
 * db-client saved query row (raw SQLite shape).
 * Mirrors columns in `db_client_saved_queries` (migration 099).
 */
export interface DBDbClientSavedQueryRow {
	id: string;
	connection_id: string;
	name: string;
	query: string;
	created_at: string;
	updated_at: string;
}

/**
 * db-client connection row (raw SQLite shape).
 * Mirrors columns in `db_client_connections` (migration 031).
 */
export interface DBDbClientConnectionRow {
	id: string;
	name: string;
	driver: 'mysql' | 'postgres' | 'sqlite' | 'mongodb' | 'redis';
	host: string | null;
	port: number | null;
	username: string | null;
	password: string | null;
	database: string | null;
	ssl_mode: 'disable' | 'require' | 'verify-ca' | 'verify-full';
	ssl_ca: string | null;
	ssh_enabled: number;
	ssh_host: string | null;
	ssh_port: number | null;
	ssh_username: string | null;
	ssh_auth_method: 'password' | 'key';
	ssh_password: string | null;
	ssh_private_key: string | null;
	ssh_passphrase: string | null;
	options_json: string | null;
	color: string | null;
	/** When set, the SSH tunnel settings come from this saved SSH connection. */
	ssh_connection_id: string | null;
	created_at: string;
	updated_at: string;
	last_used_at: string | null;
}

export interface DBSshConnectionRow {
	id: string;
	name: string;
	host: string;
	port: number;
	username: string;
	auth_method: 'password' | 'key' | 'key-file' | 'agent';
	password: string | null;
	private_key: string | null;
	private_key_path: string | null;
	passphrase: string | null;
	agent_socket: string | null;
	/** With `auth_method = 'key'`: use this key from `ssh_keys` (migration 100). */
	ssh_key_id: string | null;
	jump_connection_id: string | null;
	initial_path: string | null;
	keepalive_seconds: number;
	strict_host_key: number;
	color: string | null;
	created_at: string;
	updated_at: string;
	last_used_at: string | null;
}

export interface DBSshKnownHostRow {
	id: string;
	host: string;
	port: number;
	key_type: string;
	fingerprint: string;
	added_at: string;
	last_seen_at: string | null;
}

export interface DBSshPortForwardRow {
	id: string;
	connection_id: string;
	name: string;
	type: 'local' | 'remote' | 'dynamic';
	listen_host: string;
	listen_port: number;
	dest_host: string | null;
	dest_port: number | null;
	auto_start: number;
	created_at: string;
	updated_at: string;
}

/** Where a collection lives: inside one project, or across all of them. */
export type NoteScope = 'project' | 'global';

export interface NoteCollection {
	id: string;
	name: string;
	/** `project` — belongs to `project_id`. `global` — shown in every project. */
	scope: NoteScope;
	/** Set when `scope` is `project`, null when `scope` is `global`. */
	project_id: string | null;
	/** Place in the list the user arranged. */
	position: number;
	created_by: string | null;
	created_at: string;
	updated_at: string;
}

/** The stage of the work a column stands for; see `COLUMN_KINDS`. */
export type NoteStatus = 'todo' | 'doing' | 'review' | 'waiting' | 'done' | 'cancelled';

export type NoteColumnColor = 'slate' | 'blue' | 'cyan' | 'emerald' | 'amber' | 'orange' | 'red' | 'pink' | 'violet';

/** A column of the task board. Every project has its own set, and so do the global tasks. */
export interface NoteColumn {
	id: string;
	scope: NoteScope;
	project_id: string | null;
	name: string;
	kind: NoteStatus;
	color: NoteColumnColor;
	position: number;
	/** Where a task in it goes when it is sent to a chat; null leaves it here. */
	sent_to: string | null;
	/** Where one click moves a task on to; null offers no such click. */
	next_to: string | null;
	created_at: string;
	updated_at: string;
}

/** 0 none, 1 low, 2 medium, 3 high. */
export type NotePriority = 0 | 1 | 2 | 3;

export interface Note {
	/** Access is inherited from this collection; a note carries no scope of its own. */
	collection_id: string;
	id: string;
	title: string | null;
	content: string;
	/** Set on a task; null on a plain note. Always the kind of the column it is in. */
	status: NoteStatus | null;
	/** The board column a task is in; null on a plain note. */
	column_id: string | null;
	priority: NotePriority;
	/** A calendar day, `YYYY-MM-DD` — no time, so no time zone. */
	due_date: string | null;
	/** When it was moved to `done`; null while it is anywhere else. */
	completed_at: string | null;
	/** 1 keeps it on top of its list. */
	pinned: number;
	/** Place in its list: its collection for a note, its status column for a task. */
	position: number;
	created_by: string | null;
	created_at: string;
	/** Last change to the title or the content; moving a note does not touch it. */
	updated_at: string;
}

export interface NoteImage {
	id: string;
	note_id: string;
	file_name: string;
	mime_type: string;
	size: number;
	/** Relative to the data dir, forward-slashed — resolve via `resolveNoteImagePath`. */
	storage_path: string;
	created_at: string;
}

/**
 * A chat a note was sent to. `answered` says the AI stopped writing, not that
 * the work is finished — only the user can tell that.
 */
export interface NoteChat {
	session_id: string;
	project_id: string;
	title: string | null;
	state: 'working' | 'waiting' | 'answered' | 'failed' | 'stopped';
	/** When the note was last sent there, or the chat's last turn ended, whichever is later. */
	at: string;
}

export type NoteWithImages = Note & { images: NoteImage[]; chats: NoteChat[] };

export type NoteCollectionWithNotes = NoteCollection & { notes: NoteWithImages[] };


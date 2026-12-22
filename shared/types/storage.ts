/**
 * Settings → Storage: what Clopen keeps on disk, and what can be removed.
 *
 * One report answers both questions. The scanner measures every category once,
 * attributes what it can to a project, and prices every cleanup at the same
 * time, so the numbers a cleanup promises are the numbers the report shows.
 */

import type { EngineType } from './unified';

export type StorageCategoryId =
	| 'chats'
	| 'engine-transcripts'
	| 'engine-caches'
	| 'snapshots'
	| 'attachments'
	| 'worktrees'
	| 'preview-profiles'
	| 'stack'
	| 'other';

export interface StorageCategory {
	id: StorageCategoryId;
	bytes: number;
	/** Bytes the safe cleanups would free from this category right now. */
	reclaimableBytes: number;
}

/** Clopen data attributable to one project. */
export interface StorageProjectBreakdown {
	chats: number;
	engineTranscripts: number;
	snapshots: number;
	worktrees: number;
	previewProfiles: number;
}

export interface StorageProjectEntry {
	projectId: string;
	name: string;
	path: string;
	/** Sum of `breakdown` — Clopen's data for this project, not the project folder. */
	bytes: number;
	breakdown: StorageProjectBreakdown;
	sessionCount: number;
	slimmedSessionCount: number;
	worktreeCount: number;
	lastActivityAt: string | null;
}

export interface StorageEngineEntry {
	engine: EngineType;
	/** Session transcripts and stores. */
	transcriptBytes: number;
	transcriptCount: number;
	/** Transcripts no chat in Clopen refers to any more. */
	orphanBytes: number;
	orphanCount: number;
	/** Transcripts fully contained in a later one (Claude forks). */
	redundantBytes: number;
	redundantCount: number;
	/** Everything else under the engine's home: tool caches, logs, plugins, config. */
	otherBytes: number;
	/**
	 * The part of `otherBytes` that is tool caches (model downloads, Python
	 * environments, package caches) the "Tool caches" cleanup removes. Shown
	 * apart from the sessions, because a row reading "134 sessions · 9.5 GB"
	 * when 8.5 GB of it is a HuggingFace cache reads as sessions being heavy.
	 */
	cacheBytes: number;
}

export type CleanupActionId =
	| 'orphan-transcripts'
	| 'dedupe-transcripts'
	| 'orphan-snapshots'
	| 'orphan-attachments'
	| 'orphan-profiles'
	| 'orphan-worktree-dirs'
	| 'legacy-engine-data'
	| 'browser-cache'
	| 'tool-caches'
	| 'engine-logs'
	| 'compact-database'
	| 'stale-worktrees'
	| 'project-profiles'
	| 'empty-chats'
	| 'slim-old-chats'
	| 'delete-old-chats'
	| 'delete-all-chats';

/**
 * - `safe`        — nothing anyone uses: leftovers, duplicates, caches.
 * - `caution`     — removes something in use that comes back on its own, at a
 *                   cost (a sign-in, a download, a short pause).
 * - `destructive` — removes something that does not come back.
 */
export type CleanupTier = 'safe' | 'caution' | 'destructive';

export interface CleanupActionMeta {
	id: CleanupActionId;
	tier: CleanupTier;
	/** Takes an age threshold in days. */
	usesAge: boolean;
	/** Can be narrowed to one project. */
	projectScoped: boolean;
	/** Can run on a schedule. */
	automatable: boolean;
}

export interface CleanupEstimate {
	action: CleanupActionId;
	bytes: number;
	items: number;
	/**
	 * `bytes` is what the items measure, and deleting them may return less: a
	 * reflinked worktree shares most of its blocks with the project.
	 */
	upperBound?: boolean;
	/**
	 * Why items that exist were left out, so a button with nothing to do can say
	 * so instead of reading "Clean". Worktrees only, today.
	 */
	held?: { pending: number; unknown: number; recent: number; running: number };
}

export interface CleanupRequest {
	action: CleanupActionId;
	projectId?: string | null;
	olderThanDays?: number;
	/** Narrow a chat action to exactly these chats (Storage → a project's largest chats). */
	sessionIds?: string[];
}

export interface CleanupResult {
	action: CleanupActionId;
	/** What the disk actually gained. */
	freedBytes: number;
	items: number;
	errors: string[];
	/** Set when the action did nothing because something was in use. */
	skippedReason?: string;
	/**
	 * Bytes now free INSIDE the database that only compacting returns to the
	 * disk. Deleting or slimming chats frees pages in `app.db`, not disk space,
	 * until the file is compacted.
	 */
	compactableBytes?: number;
}

/** Free space on the volume Clopen keeps its data on. */
export interface StorageDiskStatus {
	freeBytes: number;
	totalBytes: number;
	/** `low` below LOW_DISK thresholds, `critical` below CRITICAL ones. */
	level: 'ok' | 'low' | 'critical';
	checkedAt: string;
}

/** One worktree as Storage lists it. */
export interface StorageWorktreeEntry {
	id: string;
	projectId: string;
	name: string;
	path: string;
	/** What its files measure; at most what deleting it frees when reflinked. */
	bytes: number;
	reflinked: boolean;
	createdAt: string;
	lastOpenedAt: string | null;
	/** Changes not applied to the project. Null when they could not be counted. */
	pendingChanges: number | null;
	sessionCount: number;
	/** A chat in this worktree is streaming; it cannot be deleted now. */
	running: boolean;
}

/** One chat as Storage lists it (a project's largest chats). */
export interface StorageChatEntry {
	id: string;
	title: string | null;
	bytes: number;
	messageCount: number;
	lastActivityAt: string;
	slimmed: boolean;
	running: boolean;
}

export interface StorageReport {
	generatedAt: string;
	durationMs: number;
	dataDir: string;
	totalBytes: number;
	/** The volume the data directory lives on. Null where it cannot be read. */
	disk: { totalBytes: number; freeBytes: number } | null;
	categories: StorageCategory[];
	projects: StorageProjectEntry[];
	/** Clopen data no project owns: caches, Stack, the database's own overhead. */
	unattributedBytes: number;
	engines: StorageEngineEntry[];
	/** Priced at scan time for every action that needs no parameters. */
	estimates: CleanupEstimate[];
	database: {
		fileBytes: number;
		/** Pages SQLite holds free inside the file; VACUUM returns them to the disk. */
		freeBytes: number;
		incrementalVacuum: boolean;
	};
}

export interface StorageScanStatus {
	scanning: boolean;
	phase: string | null;
	/** 0..1, null when the phase cannot tell. */
	progress: number | null;
	startedAt: string | null;
	error: string | null;
}

export interface StoragePolicyAction {
	enabled: boolean;
	olderThanDays?: number;
}

export interface StoragePolicy {
	/** Master switch for scheduled cleanup. */
	enabled: boolean;
	/** Hours between scheduled runs. */
	intervalHours: number;
	actions: Partial<Record<CleanupActionId, StoragePolicyAction>>;
	lastRunAt: string | null;
}

export interface StorageCleanupRun {
	id: number;
	action: CleanupActionId;
	trigger: 'manual' | 'auto' | 'delete';
	startedAt: string;
	finishedAt: string | null;
	freedBytes: number;
	items: number;
	error: string | null;
}

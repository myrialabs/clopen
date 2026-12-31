/**
 * Snapshot Service for Time Travel Feature (v2 - Session-Scoped)
 *
 * Architecture:
 * - Turn baseline: full scan at the start of EVERY turn (blob-stored)
 * - Per-checkpoint delta: files that changed during the turn, minus what git
 *   (see git-attribution.ts) and other chats in the same workspace account for
 * - Session-scoped restore: bidirectional (forward + backward) using session_changes,
 *   only ever of what the chat's own AI changed (see restore-plan.ts)
 * - A turn cut short by a crash is recorded by the next start (recoverInterrupted)
 *
 * Storage:
 * - Blob store: ~/.clopen/snapshots/blobs/ (content-addressable, deduped, gzipped)
 * - DB: lightweight metadata + session_changes JSON
 */

import fs from 'fs/promises';
import path from 'path';
import { snapshotQueries, sessionQueries, messageQueries, fileHistoryQueries, type SessionFileTree } from '../database/queries';
import { getDatabase } from '../database/index';
import { blobStore, type TreeMap } from './blob-store';
import { scanSnapshotFiles } from './gitignore';
import { CheckpointRules, CLOPENIGNORE_FILE, MAX_IGNORED_FILES } from './checkpoint-rules';
import { ws } from '$backend/utils/ws';
import { attributeGitChanges, committedPaths, pathsGitCanRestore, readRepoHeads, type RepoHeads } from './git-attribution';
import { fileMoves, planRestore, previewOf, isChosen, withFileUndos, type FileMove } from './restore-plan';
import { splitOwnWrites, type OwnWrite } from './user-writes';
import { readEntry, writeEntry, type EntryWrite, type FileModes } from './file-entry';
import type { DeletedItem, FileUndoResult, RestoreChoice, RestoreItem, RestoreOutcome, RestorePreview, UncoveredChange } from '$shared/types/restore';
import { RESTORE_STATES } from '$shared/types/restore';
import { TurnActivity, type ObservedOutput } from './turn-activity';
import { fileWatcher } from '../files/file-watcher';
import type { FileMode, MessageSnapshot, SessionScopedChanges } from '$shared/types/database/schema';
import { buildTurnFiles, summariseTurnFiles } from './turn-changes';
import { blobFingerprints } from './blob-fingerprints';
import { blobLineStats } from './line-stats';
import { makeScopeKey } from '$shared/utils/workspace-scope';
import { debug } from '$shared/utils/logger';

interface SnapshotMetadata {
	totalFiles: number;
	totalSize: number;
	capturedAt: string;
	snapshotType: 'delta';
	deltaSize?: number;
	storageFormat: 'blob-store';
	/** What the turn did to files a checkpoint does not keep. */
	uncovered?: UncoveredChange[];
}

/** Larger files are not kept. */
const MAX_FILE_SIZE = 50 * 1024 * 1024;

/** From here on files are read one at a time, and only while the budget lasts. */
const LARGE_FILE_SIZE = 5 * 1024 * 1024;

/** What the large files of one project may add up to; a folder of videos is not copied whole. */
const LARGE_FILES_BUDGET = 500 * 1024 * 1024;

/** A database git ignores: never kept, since a server may hold it open, but its loss matters. */
const IGNORED_DATABASE = /\.(db|sqlite3?)$/i;

/** Where a restore goes, as the way there from where the chat is. */
export interface RestoreTarget {
	/** Messages of the branch being left, back to where the two points part. */
	leaving: string[];
	/** Messages of the branch being entered, from there on. */
	entering: string[];
	/** When the turn gone back to ended (ISO); '' for before the first message. */
	time: string;
	/** Storage cleanup removed the file records of a turn being left. */
	historyCleared?: boolean;
	/** Only these files; every file of those turns without it. */
	only?: Set<string>;
}

/** What the last restore replaced, kept so it can be taken back. */
export interface RestoreUndo {
	/** HEAD before the restore; null when it was at the start. */
	previousHead: string | null;
	/** Path → content before and after the restore ('' = the file did not exist). */
	files: Map<string, OwnWrite>;
	/** What the user did, which decides the words when it is offered again. */
	kind: 'restore' | 'undo';
	/** Epoch ms. */
	at: number;
}

/** How long a restore waits for a stopped turn to finish being recorded. */
const SETTLE_TIMEOUT_MS = 15_000;

/** How often a working turn is written down as still working. */
const HEARTBEAT_MS = 2000;

/** Files per restore whose lines are counted for the dialog; a count reads both versions. */
const MAX_COUNTED_ITEMS = 300;

/** Files looked at below a folder the user deletes or moves while a turn runs. */
const MAX_OWN_WRITE_FILES = 5000;

/** Files hashed at once during a scan: hides stat/read latency without exhausting handles. */
const SCAN_CONCURRENCY = 32;

/**
 * What a running turn recorded when it began. Everything the capture needs to
 * tell the turn's own changes from everybody else's.
 */
interface TurnState {
	root: string;
	projectId: string;
	worktreeId: string | null;
	scopeKey: string;
	/** Epoch ms, taken before the baseline scan so nothing slips between them. */
	startedAt: number;
	/** HEAD of every repository in the project, for {@link attributeGitChanges}. */
	heads: RepoHeads;
	/** When this turn's tools were running. See turn-activity.ts. */
	activity: TurnActivity;
	/** What the scan before the turn left out; a file from here was not made by the turn. */
	unseen: string[];
	/** Files no checkpoint keeps, as they were before the turn. */
	uncovered: Map<string, FileStamp>;
	/** Writes by the user during the turn that passed through Clopen, per file. */
	ownWrites: Map<string, OwnWrite[]>;
	/** The message the turn answers, once saved. */
	messageId: string | null;
	/** Epoch ms the turn was last written down as working. */
	notedAt: number;
}

/** How a file that is not kept can still be seen to have changed. */
interface FileStamp {
	size: number;
	mtimeMs: number;
}

interface TreeScan {
	tree: TreeMap;
	modes: FileModes;
	skipped: string[];
	unseen: string[];
	/** The files among `unseen`, or kept in an older version only, that are too large. */
	oversized: Map<string, FileStamp>;
}

/** Whether `relativePath` is one of `entries`, or inside a folder of them. */
function coveredBy(entries: ReadonlySet<string>, relativePath: string): boolean {
	if (entries.has(relativePath)) return true;
	let end = relativePath.indexOf('/');
	while (end !== -1) {
		if (entries.has(relativePath.slice(0, end + 1))) return true;
		end = relativePath.indexOf('/', end + 1);
	}
	return false;
}

/** A path inside `root` relative to it, or null when it is outside. */
function relativeInside(root: string, absolutePath: string): string | null {
	const relative = path.relative(root, absolutePath);
	if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
	return relative.replace(/\\/g, '/');
}

function isMissingFile(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

async function forEachConcurrently<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const item = items[next++];
			await work(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function parseChanges(json: string | null | undefined): SessionScopedChanges {
	if (!json) return {};
	try {
		return JSON.parse(json) as SessionScopedChanges;
	} catch {
		return {};
	}
}

/** The changes a snapshot noted for files it does not keep. */
function parseUncovered(metadata: string | null | undefined): UncoveredChange[] {
	if (!metadata) return [];
	try {
		return (JSON.parse(metadata) as SnapshotMetadata).uncovered ?? [];
	} catch {
		return [];
	}
}

/**
 * Remove `dir` and its parents while they are empty, never `root` itself, and
 * none that was there before `since` (epoch ms): an empty `uploads/` belongs to
 * the project. Where the disk does not record when a folder was made, its
 * answer is newer than that, and the folder goes.
 */
async function removeEmptyParents(root: string, dir: string, since: number): Promise<void> {
	let current = dir;
	while (current.startsWith(root + path.sep) && current !== root) {
		try {
			if ((await fs.readdir(current)).length > 0) return;
			const made = (await fs.stat(current)).birthtimeMs;
			if (made > 0 && made < since) return;
			await fs.rmdir(current);
		} catch {
			return;
		}
		current = path.dirname(current);
	}
}

/** Everything that differs between two trees, as oldHash/newHash pairs. */
function diffTrees(before: TreeMap, after: TreeMap): SessionScopedChanges {
	const changes: SessionScopedChanges = {};
	for (const [filepath, newHash] of Object.entries(after)) {
		const oldHash = before[filepath] || '';
		if (oldHash !== newHash) changes[filepath] = { oldHash, newHash };
	}
	for (const [filepath, oldHash] of Object.entries(before)) {
		if (!(filepath in after)) changes[filepath] = { oldHash, newHash: '' };
	}
	return changes;
}

/** Note on each change what the file was and is, where that is more than a plain file. */
function withModes(changes: SessionScopedChanges, before: FileModes | null, after: FileModes): SessionScopedChanges {
	for (const [filepath, change] of Object.entries(changes)) {
		const oldMode = before?.[filepath];
		const newMode = after[filepath];
		if (oldMode !== undefined && change.oldHash) change.oldMode = oldMode;
		if (newMode !== undefined && change.newHash) change.newMode = newMode;
	}
	return changes;
}

export class SnapshotService {
	private static instance: SnapshotService;

	/**
	 * Per-session tree: sessionId → TreeMap. Re-taken at the start of every
	 * turn, and after each capture and restore.
	 */
	private sessionBaselines = new Map<string, TreeMap>();

	/** What the files of each session's tree are besides their content; null when not known. */
	private sessionModes = new Map<string, FileModes | null>();

	/** Turns currently running, by session. */
	private activeTurns = new Map<string, TurnState>();

	/**
	 * Per-session work queue. A turn's baseline, its capture and a restore
	 * all read and replace the same tree, and they must not interleave: a
	 * capture still scanning when the next turn begins would fold that turn's
	 * first writes into the one before it.
	 */
	private sessionQueues = new Map<string, Promise<void>>();

	/** Ignored folders already announced as too big to keep, keyed by root + folder. */
	private announcedSkips = new Set<string>();

	/** Writes running turns down as still working, while any is. */
	private heartbeat: ReturnType<typeof setInterval> | null = null;

	/** Each session's last restore, until its next turn begins. */
	private undoRecords = new Map<string, RestoreUndo>();

	private constructor() {}

	static getInstance(): SnapshotService {
		if (!SnapshotService.instance) {
			SnapshotService.instance = new SnapshotService();
		}
		return SnapshotService.instance;
	}

	private enqueue<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
		const previous = this.sessionQueues.get(sessionId) ?? Promise.resolve();
		const result = previous.then(work);
		const tail = result.then(() => undefined, () => undefined);
		this.sessionQueues.set(sessionId, tail);
		void tail.then(() => {
			if (this.sessionQueues.get(sessionId) === tail) this.sessionQueues.delete(sessionId);
		});
		return result;
	}

	// ========================================================================
	// Scanning
	// ========================================================================

	/**
	 * Hash every snapshot-eligible file under `root`.
	 *
	 * `previous` is the tree this scan replaces, and it decides what a file
	 * that cannot be read right now becomes: whatever it was. Only a file that
	 * is really gone is left out — anything else (a directory git or the OS
	 * could not list, a permission error, a file that grew past the size cap)
	 * used to fall out of the tree and be recorded as a deletion, which a later
	 * restore would then carry out. The same holds for a file the scan stopped
	 * listing while it is still on disk: a line added to `.clopenignore`, an
	 * ignored folder that grew past its cap.
	 */
	private async scanTree(
		root: string,
		previous: TreeMap
	): Promise<TreeScan> {
		const scan = await scanSnapshotFiles(root, { pruneGenerated: true, checkpoint: await CheckpointRules.load(root) });
		if (scan.incomplete.includes('')) {
			throw new Error(`Could not list the files of ${root}`);
		}

		const tree: TreeMap = {};
		const modes: FileModes = {};
		const unseen = [...scan.unseen];
		const oversized = new Map<string, FileStamp>();
		const large: Array<{ filepath: string; relativePath: string; stat: FileStamp }> = [];

		const take = async (filepath: string, relativePath: string): Promise<void> => {
			try {
				const entry = await readEntry(filepath);
				if (!entry) return;
				tree[relativePath] = entry.hash;
				if (entry.mode !== undefined) modes[relativePath] = entry.mode;
			} catch (error) {
				if (isMissingFile(error)) return;
				if (previous[relativePath]) tree[relativePath] = previous[relativePath];
			}
		};

		if (scan.incomplete.length > 0) {
			for (const [filepath, hash] of Object.entries(previous)) {
				if (scan.incomplete.some((dir) => filepath.startsWith(dir))) tree[filepath] = hash;
			}
		}

		await forEachConcurrently(scan.files, SCAN_CONCURRENCY, async (filepath) => {
			const relativePath = path.relative(root, filepath).replace(/\\/g, '/');
			const stat = await fs.lstat(filepath).catch(() => null);
			if (stat?.isFile() && stat.size > LARGE_FILE_SIZE) {
				large.push({ filepath, relativePath, stat: { size: stat.size, mtimeMs: stat.mtimeMs } });
				return;
			}
			await take(filepath, relativePath);
		});

		// Smallest first, so which ones the budget covers does not depend on the
		// order the disk listed them in.
		large.sort((a, b) => a.stat.size - b.stat.size || a.relativePath.localeCompare(b.relativePath));
		let budget = LARGE_FILES_BUDGET;
		for (const { filepath, relativePath, stat } of large) {
			if (stat.size <= MAX_FILE_SIZE && stat.size <= budget && !scan.ignored.has(filepath)) {
				budget -= stat.size;
				await take(filepath, relativePath);
				continue;
			}
			oversized.set(relativePath, stat);
			if (previous[relativePath]) tree[relativePath] = previous[relativePath];
			else unseen.push(relativePath);
		}

		const unlisted = Object.keys(previous).filter((relativePath) => !(relativePath in tree));
		// On a disk that ignores letter case, `Foo.ts` is still found after it was
		// renamed to `foo.ts` — as the very file listed under its new name.
		const listedByLowerCase = new Map(unlisted.length > 0 ? Object.keys(tree).map((name) => [name.toLowerCase(), name]) : []);
		await forEachConcurrently(unlisted, SCAN_CONCURRENCY, async (relativePath) => {
			try {
				const stat = await fs.lstat(path.join(root, relativePath));
				const renamedTo = listedByLowerCase.get(relativePath.toLowerCase());
				if (renamedTo && (await fs.lstat(path.join(root, renamedTo))).ino === stat.ino) return;
				if (stat.isFile() || stat.isSymbolicLink()) tree[relativePath] = previous[relativePath];
			} catch (error) {
				// Unreadable is not gone.
				if (!isMissingFile(error)) tree[relativePath] = previous[relativePath];
			}
		});

		return { tree, modes, skipped: scan.skipped, unseen, oversized };
	}

	/** The files no checkpoint keeps whose loss is worth naming, as they are now. */
	private async stampUncovered(root: string, scan: TreeScan): Promise<Map<string, FileStamp>> {
		const stamps = new Map(scan.oversized);
		for (const relativePath of scan.unseen) {
			if (!IGNORED_DATABASE.test(relativePath) || stamps.has(relativePath)) continue;
			const stat = await fs.stat(path.join(root, relativePath)).catch(() => null);
			if (stat) stamps.set(relativePath, { size: stat.size, mtimeMs: stat.mtimeMs });
		}
		return stamps;
	}

	/** What the turn did to files no checkpoint keeps. */
	private async uncoveredChanges(turn: TurnState, scan: TreeScan): Promise<UncoveredChange[]> {
		const changes: UncoveredChange[] = [];
		const note = async (filepath: string, change: UncoveredChange['change']) => {
			const times = await this.changeTimes(turn, filepath, { oldHash: '', newHash: change === 'deleted' ? '' : 'on disk' });
			const own = turn.ownWrites.has(filepath);
			if (!own && times.some((time) => turn.activity.wasRunningAt(time))) changes.push({ path: filepath, change });
		};
		for (const [filepath, before] of turn.uncovered) {
			const now = await fs.stat(path.join(turn.root, filepath)).catch(() => null);
			if (!now) await note(filepath, 'deleted');
			// A database is written by whatever uses it, all the time.
			else if (scan.oversized.has(filepath) && (now.size !== before.size || now.mtimeMs !== before.mtimeMs)) await note(filepath, 'edited');
		}
		const known = new Set(turn.unseen);
		for (const filepath of scan.oversized.keys()) {
			if (turn.uncovered.has(filepath) || coveredBy(known, filepath)) continue;
			// Still in the tree, as it was before it grew too large.
			await note(filepath, filepath in scan.tree ? 'edited' : 'added');
		}
		return changes.sort((a, b) => a.path.localeCompare(b.path));
	}

	/** Tell the project, once per folder, that an ignored folder is too big to keep. */
	private announceSkippedFolders(projectId: string, root: string, skipped: string[]): void {
		const fresh = skipped.filter((folder) => {
			const key = `${root}\0${folder}`;
			if (this.announcedSkips.has(key)) return false;
			this.announcedSkips.add(key);
			return true;
		});
		if (fresh.length === 0) return;
		debug.log('snapshot', `Ignored folders over ${MAX_IGNORED_FILES} files, left out of checkpoints (add to ${CLOPENIGNORE_FILE} to silence): ${fresh.join(', ')}`);
		try {
			ws.emit.project(projectId, 'snapshot:folders-skipped', { projectId, folders: fresh });
		} catch (error) {
			debug.warn('snapshot', 'Failed to announce skipped folders:', error);
		}
	}

	// ========================================================================
	// Session Baseline
	// ========================================================================

	/**
	 * Re-take a session's tree from disk and remember it, in memory and in the
	 * database (so it survives a restart). Not queued: callers already are.
	 *
	 * With `recordOutside`, whatever changed since the chat last looked is
	 * first written down as changed outside its turns — the user's edits, a
	 * script, another chat — so a restore can offer to undo it. A restore's
	 * own rescan passes false: its writes are not news.
	 */
	private async rescanBaseline(
		projectPath: string,
		sessionId: string,
		recordOutside = false
	): Promise<{ heads: RepoHeads; scan: TreeScan } | null> {
		try {
			const known = fileHistoryQueries.getTree(sessionId);
			const takenAt = new Date().toISOString();
			const [heads, scan] = await Promise.all([
				readRepoHeads(projectPath).catch((error) => {
					debug.warn('snapshot', 'Could not read repository HEADs:', error);
					return new Map() as RepoHeads;
				}),
				this.scanTree(projectPath, this.sessionBaselines.get(sessionId) ?? known?.tree ?? {})
			]);
			if (recordOutside && known) await this.recordOutsideChanges(projectPath, sessionId, known, scan);
			this.rememberTree(sessionId, scan, heads, takenAt);
			debug.log('snapshot', `Session baseline taken: ${Object.keys(scan.tree).length} files for session ${sessionId}`);
			return { heads, scan };
		} catch (error) {
			debug.error('snapshot', 'Error taking session baseline:', error);
			return null;
		}
	}

	private rememberTree(sessionId: string, { tree, modes }: TreeScan, heads: RepoHeads, takenAt: string): void {
		this.sessionBaselines.set(sessionId, tree);
		this.sessionModes.set(sessionId, modes);
		try {
			fileHistoryQueries.saveTree(sessionId, { tree, heads: [...heads], takenAt, modes });
		} catch (error) {
			debug.warn('snapshot', 'Could not save the session\'s view of the files:', error);
		}
	}

	/** The repository HEADs the session's last view of the files was taken at. */
	private savedHeads(sessionId: string): RepoHeads | null {
		const heads = fileHistoryQueries.getTree(sessionId)?.heads;
		return heads ? new Map(heads) as RepoHeads : null;
	}

	/**
	 * Write down what changed between the chat's last view and `tree`, minus
	 * what moving HEAD explains: a pull or a checkout is git's business, and
	 * offering to undo it would put another branch's files back.
	 */
	private async recordOutsideChanges(
		projectPath: string,
		sessionId: string,
		known: SessionFileTree,
		scan: TreeScan
	): Promise<void> {
		const changes = withModes(diffTrees(known.tree, scan.tree), known.modes, scan.modes);
		if (Object.keys(changes).length === 0) return;
		const git = await attributeGitChanges(projectPath, new Map(known.heads), Date.parse(known.takenAt), changes);
		for (const filepath of git.explained) delete changes[filepath];
		for (const [filepath, oldHash] of git.rebased) {
			if (oldHash === changes[filepath].newHash) delete changes[filepath];
			else changes[filepath].oldHash = oldHash;
		}
		fileHistoryQueries.addOutsideChanges(sessionId, known.takenAt, changes);
		if (Object.keys(changes).length > 0) {
			debug.log('snapshot', `${Object.keys(changes).length} file(s) changed outside session ${sessionId}`);
		}
	}

	private async getSessionBaseline(
		projectPath: string,
		sessionId: string
	): Promise<TreeMap> {
		const baseline = this.sessionBaselines.get(sessionId);
		if (baseline) return baseline;
		// After a restart mid-turn the saved view is still the turn's "before".
		const saved = fileHistoryQueries.getTree(sessionId);
		if (saved) {
			this.sessionBaselines.set(sessionId, saved.tree);
			this.sessionModes.set(sessionId, saved.modes);
			return saved.tree;
		}
		return (await this.rescanBaseline(projectPath, sessionId))?.scan.tree ?? {};
	}

	// ========================================================================
	// Turn lifecycle
	// ========================================================================

	/**
	 * Start a turn: take the "before" picture this turn will be measured
	 * against.
	 *
	 * Re-taken at EVERY turn, not only the first. The tree used to be carried
	 * over from the previous capture, so everything that happened while the
	 * chat sat idle — a pull, a branch switch, the user's own edits, another
	 * chat's work — was charged to whichever turn came next, and undoing that
	 * turn reverted it.
	 *
	 * Must complete before the engine can write (the caller awaits it). Never
	 * throws: a turn without a fresh baseline still runs, it just measures
	 * against the last good one.
	 */
	async beginTurn(projectPath: string, projectId: string, sessionId: string): Promise<void> {
		await this.enqueue(sessionId, async () => {
			await this.recoverInterrupted(sessionId);
			const worktreeId = sessionQueries.getById(sessionId)?.worktree_id ?? null;
			const startedAt = Date.now();
			// A new turn moves on from the last restore: undoing it now would
			// throw away what this turn is about to do.
			this.forgetUndo(sessionId);
			let view = await this.rescanBaseline(projectPath, sessionId, true);
			if (!view) {
				// Usually another program holding the repository for a moment.
				await new Promise((resolve) => setTimeout(resolve, 300));
				view = await this.rescanBaseline(projectPath, sessionId, true);
			}
			if (!view && !fileHistoryQueries.getTree(sessionId)) this.announceUnrecorded(projectId, sessionId);
			this.openTurn(sessionId, {
				root: projectPath,
				projectId,
				worktreeId,
				scopeKey: makeScopeKey(projectId, worktreeId),
				startedAt,
				heads: view?.heads ?? this.savedHeads(sessionId) ?? new Map() as RepoHeads,
				activity: new TurnActivity(startedAt),
				unseen: view?.scan.unseen ?? [],
				uncovered: view ? await this.stampUncovered(projectPath, view.scan) : new Map(),
				ownWrites: new Map(),
				messageId: null,
				notedAt: startedAt
			});
		});
	}

	private openTurn(sessionId: string, turn: TurnState): void {
		this.activeTurns.set(sessionId, turn);
		try {
			fileHistoryQueries.saveRunningTurn({
				session_id: sessionId,
				project_id: turn.projectId,
				root: turn.root,
				message_id: turn.messageId,
				started_at: turn.startedAt,
				last_active_at: turn.startedAt,
				unseen: JSON.stringify(turn.unseen)
			});
		} catch (error) {
			debug.warn('snapshot', 'Could not write the running turn down:', error);
		}
		if (!this.heartbeat) {
			this.heartbeat = setInterval(() => {
				for (const [id, running] of this.activeTurns) if (running.activity.isBusy) this.noteActive(id, running);
			}, HEARTBEAT_MS);
			this.heartbeat.unref?.();
		}
	}

	/** Write down that a turn's agent is working, at most every HEARTBEAT_MS. */
	private noteActive(sessionId: string, turn: TurnState): void {
		const now = Date.now();
		if (now - turn.notedAt < HEARTBEAT_MS / 2) return;
		turn.notedAt = now;
		try {
			fileHistoryQueries.touchRunningTurn(sessionId, now);
		} catch { /* the database is going away with the server */ }
	}

	/** The message a turn answers was saved: its changes belong to it from here on. */
	async noteTurnMessage(sessionId: string, messageId: string): Promise<void> {
		await this.enqueue(sessionId, async () => {
			const turn = this.activeTurns.get(sessionId);
			if (!turn) return;
			turn.messageId = messageId;
			fileHistoryQueries.setRunningTurnMessage(sessionId, messageId);
		});
	}

	/** Tell the project that this turn's file changes can't be recorded. */
	private announceUnrecorded(projectId: string, chatSessionId: string): void {
		try {
			ws.emit.project(projectId, 'snapshot:not-recorded', { projectId, chatSessionId });
		} catch (error) {
			debug.warn('snapshot', 'Failed to announce an unrecorded turn:', error);
		}
	}

	/**
	 * Record a turn the server did not live to see the end of. What changed up
	 * to when its agent was last seen working is the turn's; anything later may
	 * as well be the user's, and is marked so that an undo asks about it.
	 *
	 * Not queued: callers already are.
	 */
	private async recoverInterrupted(sessionId: string): Promise<boolean> {
		if (this.activeTurns.has(sessionId)) return false;
		const row = fileHistoryQueries.getRunningTurn(sessionId);
		if (!row) return false;
		const session = sessionQueries.getById(sessionId);
		const saved = fileHistoryQueries.getTree(sessionId);
		// Never got as far as its message, already recorded, or nothing to compare with.
		if (!session || !row.message_id || !saved || snapshotQueries.getByMessageId(row.message_id)) {
			fileHistoryQueries.removeRunningTurn(sessionId);
			return false;
		}
		// The folder may be on a drive that is not there right now: keep the row.
		if (!(await fs.stat(row.root).then((stat) => stat.isDirectory(), () => false))) return false;

		const worktreeId = session.worktree_id ?? null;
		let unseen: string[] = [];
		try {
			unseen = JSON.parse(row.unseen) as string[];
		} catch { /* judged without it */ }
		try {
			this.sessionBaselines.delete(sessionId);
			this.sessionModes.delete(sessionId);
			await this.captureTurn(row.root, row.project_id, sessionId, row.message_id, {
				root: row.root,
				projectId: row.project_id,
				worktreeId,
				scopeKey: makeScopeKey(row.project_id, worktreeId),
				startedAt: row.started_at,
				heads: new Map(saved.heads) as RepoHeads,
				activity: TurnActivity.between(row.started_at, row.last_active_at),
				unseen,
				uncovered: new Map(),
				ownWrites: new Map(),
				messageId: row.message_id,
				notedAt: row.last_active_at
			});
			fileHistoryQueries.removeRunningTurn(sessionId);
			debug.log('snapshot', `Recorded the interrupted turn of session ${sessionId}`);
			return true;
		} catch (error) {
			debug.warn('snapshot', `Could not record the interrupted turn of ${sessionId} yet:`, error);
			return false;
		}
	}

	/** On start: finish the record of every turn the last run left open. */
	async recoverInterruptedTurns(): Promise<void> {
		for (const row of fileHistoryQueries.getRunningTurns()) {
			const recorded = await this.enqueue(row.session_id, () => this.recoverInterrupted(row.session_id));
			if (!recorded) continue;
			try {
				ws.emit.signedIn('snapshot:captured', { projectId: row.project_id, chatSessionId: row.session_id });
			} catch { /* nobody connected yet */ }
		}
	}

	/** Resolves once no turn of the session is open; throws when that takes too long. */
	async whenSettled(sessionId: string): Promise<void> {
		const deadline = Date.now() + SETTLE_TIMEOUT_MS;
		while (this.activeTurns.has(sessionId)) {
			if (Date.now() > deadline) throw new Error('The agent is still stopping. Try again in a moment.');
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}

	/**
	 * Run something the user does to files (`paths`, absolute; a folder stands
	 * for what is in it), so a turn running in the same folder does not take it
	 * for its own work. Costs nothing while no turn runs there.
	 */
	async asUser<T>(paths: string[], work: () => Promise<T>): Promise<T> {
		const turns = [...this.activeTurns.values()].filter((turn) => paths.some((p) => relativeInside(turn.root, p) !== null));
		if (turns.length === 0) return work();
		const before = await this.hashesUnder(paths);
		try {
			return await work();
		} finally {
			const after = await this.hashesUnder(paths);
			// Past the limit the two lists need not hold the same files, so only
			// one that is in both says something.
			const partial = Math.max(before.size, after.size) >= MAX_OWN_WRITE_FILES;
			for (const file of new Set([...before.keys(), ...after.keys()])) {
				if (partial && !(before.has(file) && after.has(file))) continue;
				this.addOwnWrite(turns, file, { before: before.get(file) ?? '', after: after.get(file) ?? '' });
			}
		}
	}

	private addOwnWrite(turns: TurnState[], absolutePath: string, write: OwnWrite): void {
		if (write.before === write.after) return;
		for (const turn of turns) {
			const relativePath = relativeInside(turn.root, absolutePath);
			if (!relativePath) continue;
			const list = turn.ownWrites.get(relativePath);
			if (list) list.push(write);
			else turn.ownWrites.set(relativePath, [write]);
		}
	}

	/** Content hash of each file at or under `paths` (absolute), as far as they can be read. */
	private async hashesUnder(paths: string[]): Promise<Map<string, string>> {
		const files: string[] = [];
		const collect = async (target: string): Promise<void> => {
			if (files.length >= MAX_OWN_WRITE_FILES) return;
			const stat = await fs.lstat(target).catch(() => null);
			if (stat?.isDirectory()) {
				if (['.git', 'node_modules'].includes(path.basename(target))) return;
				for (const name of await fs.readdir(target).catch(() => [])) await collect(path.join(target, name));
			} else if (stat && stat.size <= LARGE_FILE_SIZE) {
				files.push(target);
			}
		};
		for (const target of paths) await collect(target);
		const hashes = new Map<string, string>();
		await forEachConcurrently(files, SCAN_CONCURRENCY, async (file) => {
			const entry = await readEntry(file).catch(() => null);
			if (entry) hashes.set(file, entry.hash);
		});
		return hashes;
	}

	/** Feed a running turn's engine output, to learn when its tools ran. */
	observeEngineOutput(sessionId: string, output: ObservedOutput): void {
		const turn = this.activeTurns.get(sessionId);
		if (!turn) return;
		turn.activity.observe(output);
		this.noteActive(sessionId, turn);
	}

	/** Close a turn that will not be captured (it failed before it began). */
	async endTurn(sessionId: string): Promise<void> {
		await this.enqueue(sessionId, async () => {
			this.finishTurn(sessionId);
			fileHistoryQueries.removeRunningTurn(sessionId);
		});
	}

	private finishTurn(sessionId: string): void {
		const turn = this.activeTurns.get(sessionId);
		if (!turn) return;
		this.activeTurns.delete(sessionId);
		if (this.activeTurns.size === 0 && this.heartbeat) {
			clearInterval(this.heartbeat);
			this.heartbeat = null;
		}

		// The dirty set feeds every running turn's live indicators in this
		// workspace, so it is only cleared once none is left running.
		const othersRunning = Array.from(this.activeTurns.values()).some((t) => t.scopeKey === turn.scopeKey);
		if (!othersRunning) fileWatcher.clearDirtyFiles(turn.scopeKey);
	}

	/**
	 * Whose each change is, as far as it can be told.
	 *
	 * `foreign` is another chat's in the same workspace: it already recorded the
	 * exact same result since this turn began, or one of its tools was running
	 * when the file was written and none of this turn's was. `unsure` is a change
	 * nothing ties to this turn: none of its tools was running, so it was the
	 * user in another program or something left running — or another chat's tool
	 * ran at the same moment and neither names the file. It stays in the turn's
	 * record, since it did change while the turn ran, but an undo asks first.
	 */
	private async attributeWrites(
		sessionId: string,
		turn: TurnState,
		changes: SessionScopedChanges
	): Promise<{ foreign: Set<string>; unsure: Set<string> }> {
		const foreign = new Set<string>();
		const unsure = new Set<string>();
		const paths = Object.keys(changes);
		if (paths.length === 0) return { foreign, unsure };

		const others = Array.from(this.activeTurns.entries())
			.filter(([id, other]) => id !== sessionId && other.scopeKey === turn.scopeKey)
			.map(([, other]) => other);

		const claimed = new Map<string, Set<string>>();
		for (const row of this.getScopeSnapshotsSince(turn, sessionId)) {
			for (const [filepath, change] of Object.entries(parseChanges(row.session_changes))) {
				const hashes = claimed.get(filepath) ?? new Set<string>();
				hashes.add(change.newHash);
				claimed.set(filepath, hashes);
			}
		}

		await forEachConcurrently(paths, SCAN_CONCURRENCY, async (filepath) => {
			if (claimed.get(filepath)?.has(changes[filepath].newHash)) {
				foreign.add(filepath);
				return;
			}
			const times = await this.changeTimes(turn, filepath, changes[filepath]);
			const during = (activity: TurnActivity) => times.some((time) => activity.wasRunningAt(time));
			const mine = during(turn.activity);
			const theirs = others.filter((other) => during(other.activity));
			if (mine && theirs.length === 0) return;
			const named = turn.activity.mentions(filepath);
			if (theirs.length > 0 && (!mine || (!named && theirs.some((other) => other.activity.mentions(filepath))))) {
				foreign.add(filepath);
				return;
			}
			if (named && !theirs.some((other) => other.activity.mentions(filepath))) return;
			unsure.add(filepath);
		});
		return { foreign, unsure };
	}

	/**
	 * When a change may have happened (epoch ms); empty when nothing says.
	 *
	 * A file still on disk carries two times: its modification time, which a
	 * copy or an unpacked archive brings along from the original, and the time
	 * the file itself was last touched, which cannot be set. A deleted one has
	 * neither, so the watcher's record of the event is used, and failing that
	 * the nearest surviving directory's — removing an entry updates it.
	 */
	private async changeTimes(
		turn: TurnState,
		filepath: string,
		change: SessionScopedChanges[string]
	): Promise<number[]> {
		if (change.newHash) {
			const stat = await fs.lstat(path.join(turn.root, filepath)).catch(() => null);
			return stat ? [stat.mtimeMs, stat.ctimeMs] : [];
		}

		const seen = fileWatcher.getLastChangeAt(turn.scopeKey, filepath);
		if (seen !== undefined) return [seen];

		let dir = path.dirname(filepath);
		while (true) {
			try {
				return [(await fs.stat(path.join(turn.root, dir === '.' ? '' : dir))).mtimeMs];
			} catch {
				if (dir === '.' || dir === '') return [];
				dir = path.dirname(dir);
			}
		}
	}

	/** Other chats' snapshots in the same workspace, captured since `turn` began. */
	private getScopeSnapshotsSince(turn: TurnState, sessionId: string): Array<{ session_changes: string | null }> {
		const db = getDatabase();
		return db.prepare(`
			SELECT s.session_changes FROM message_snapshots s
			JOIN chat_sessions c ON c.id = s.session_id
			WHERE c.project_id = ? AND s.session_id != ? AND s.created_at >= ?
				AND (s.is_deleted IS NULL OR s.is_deleted = 0)
				AND COALESCE(c.worktree_id, '') = ?
		`).all(
			turn.projectId,
			sessionId,
			new Date(turn.startedAt).toISOString(),
			turn.worktreeId ?? ''
		) as Array<{ session_changes: string | null }>;
	}

	// ========================================================================
	// In-flight turn
	// ========================================================================

	/**
	 * The hash a file had when the running turn started.
	 *
	 * `known: false` means this session has no baseline at all, which is not the
	 * same as "the file is new" — the caller must not read an absent baseline as
	 * an empty file, or every file in the project would look freshly created.
	 */
	getBaselineHash(sessionId: string, relativePath: string): { known: boolean; hash: string } {
		const baseline = this.sessionBaselines.get(sessionId);
		if (!baseline) return { known: false, hash: '' };
		return { known: true, hash: baseline[relativePath] || '' };
	}

	/**
	 * Changes made since the turn began, for a turn that is still running.
	 *
	 * The settled source of truth is `captureSnapshot`, but it only lands when
	 * the stream ends — and the AI-change indicators have to light up while the
	 * model is still working. This answers the same question early, from the
	 * same baseline, without writing anything: no snapshot row, no baseline
	 * move, no dirty-set clear. Whatever it reports is replaced wholesale by the
	 * real capture a moment later, which also applies the git attribution this
	 * cheaper read skips.
	 *
	 * Candidates come from the file watcher's dirty set, so the cost is
	 * proportional to what actually changed rather than to repository size. The
	 * watcher only runs while a client is watching the project — which is
	 * exactly when a panel that renders these indicators is mounted — and any
	 * event it missed is recovered by the full scan at turn end.
	 */
	async getPendingChanges(
		projectPath: string,
		scopeKey: string,
		sessionId: string
	): Promise<SessionScopedChanges> {
		// No running turn, or no baseline for it: nothing this chat is doing now.
		// Building a baseline here would hash the mid-turn disk state and declare
		// it unchanged, blinding the indicators for the whole turn — so decline.
		const turn = this.activeTurns.get(sessionId);
		const baseline = this.sessionBaselines.get(sessionId);
		if (!turn || !baseline) return {};

		const dirty = fileWatcher.getDirtyFiles(scopeKey);
		if (dirty.size === 0) return {};

		// A path already in the baseline passed the gitignore-aware scan once, so
		// it needs no second opinion. Only genuinely new paths do, and only those
		// make us pay for a scan.
		let eligible: Set<string> | null = null;
		const hasNewPaths = Array.from(dirty).some((relativePath) => !(relativePath in baseline));
		if (hasNewPaths) {
			try {
				const { files } = await scanSnapshotFiles(projectPath, {
					pruneGenerated: true,
					checkpoint: await CheckpointRules.load(projectPath)
				});
				eligible = new Set(
					files.map((filepath) => path.relative(projectPath, filepath).replace(/\\/g, '/'))
				);
			} catch (error) {
				debug.warn('snapshot', 'Pending-change scan failed, reporting tracked files only:', error);
			}
		}

		const changes: SessionScopedChanges = {};

		for (const relativePath of dirty) {
			// An unknown path is only reported once the scan has vouched for it —
			// so a build artifact or an ignored temp file never becomes a dot.
			const oldHash = baseline[relativePath] || '';
			if (!oldHash && !eligible?.has(relativePath)) continue;

			const fullPath = path.join(projectPath, relativePath);
			try {
				if ((await fs.lstat(fullPath)).size > LARGE_FILE_SIZE) continue;

				const entry = await readEntry(fullPath);
				if (entry && entry.hash !== oldHash) {
					changes[relativePath] = { oldHash, newHash: entry.hash };
				}
			} catch (error) {
				// Gone from disk: a deletion when we knew the file, nothing otherwise
				// (a temp file the turn created and removed again). Unreadable is
				// not gone.
				if (oldHash && isMissingFile(error)) changes[relativePath] = { oldHash, newHash: '' };
			}
		}

		const unseen = new Set(turn.unseen);
		for (const filepath of Object.keys(changes)) {
			if (!changes[filepath].oldHash && coveredBy(unseen, filepath)) delete changes[filepath];
		}
		splitOwnWrites(changes, turn.ownWrites);
		for (const filepath of (await this.attributeWrites(sessionId, turn, changes)).foreign) {
			delete changes[filepath];
		}

		return changes;
	}

	// ========================================================================
	// Snapshot Capture
	// ========================================================================

	/**
	 * Capture the end of a turn: what changed on disk since it began, minus
	 * what git and other chats account for. Closes the turn.
	 */
	captureSnapshot(
		projectPath: string,
		projectId: string,
		sessionId: string,
		messageId: string
	): Promise<MessageSnapshot> {
		return this.enqueue(sessionId, async () => {
			const turn = this.activeTurns.get(sessionId);
			try {
				const snapshot = await this.captureTurn(projectPath, projectId, sessionId, messageId, turn);
				fileHistoryQueries.removeRunningTurn(sessionId);
				return snapshot;
			} catch (error) {
				// The turn stays written down: whatever needs its record next tries again.
				this.keepForRecovery(sessionId, messageId, turn);
				throw error;
			} finally {
				this.finishTurn(sessionId);
			}
		});
	}

	private keepForRecovery(sessionId: string, messageId: string, turn: TurnState | undefined): void {
		if (!turn) return;
		try {
			fileHistoryQueries.setRunningTurnMessage(sessionId, messageId);
			fileHistoryQueries.touchRunningTurn(sessionId, Date.now());
		} catch { /* the database is going away with the server */ }
	}

	/**
	 * A message the user sent while the turn ran was taken in by the engine:
	 * what the turn changed so far is captured for the message it answered
	 * (`messageId`), and a new turn starts for the one taken in — the way a
	 * turn ends and the next begins, but in one step and without a new scan:
	 * the disk the capture just read IS the next turn's "before", and nothing
	 * happened between them that is not this chat's.
	 */
	splitTurn(
		projectPath: string,
		projectId: string,
		sessionId: string,
		messageId: string
	): Promise<MessageSnapshot> {
		return this.enqueue(sessionId, async () => {
			const turn = this.activeTurns.get(sessionId);
			try {
				return await this.captureTurn(projectPath, projectId, sessionId, messageId, turn);
			} finally {
				this.finishTurn(sessionId);
				if (turn) {
					const startedAt = Date.now();
					// The tools still running are the new turn's: the boundary had none.
					this.openTurn(sessionId, {
						...turn,
						startedAt,
						heads: this.savedHeads(sessionId) ?? turn.heads,
						activity: new TurnActivity(startedAt),
						ownWrites: new Map(),
						messageId: null,
						notedAt: startedAt
					});
				}
			}
		});
	}

	private async captureTurn(
		projectPath: string,
		projectId: string,
		sessionId: string,
		messageId: string,
		turn: TurnState | undefined
	): Promise<MessageSnapshot> {
		try {
			const previousSnapshots = snapshotQueries.getBySessionId(sessionId);
			const previousSnapshot = previousSnapshots.length > 0
				? previousSnapshots[previousSnapshots.length - 1]
				: null;

			// The disk at the start of this turn.
			const previousTree = await this.getSessionBaseline(projectPath, sessionId);

			// The source of truth is the DISK, not the file watcher's dirty set. The
			// watcher only runs while the Files/Git panel is mounted, so relying on it
			// silently dropped snapshots whenever the user chatted with those panels
			// closed. A gitignore-aware scan + hash diff against the baseline is
			// always correct, and blobStore.hashFile's mtime+size cache keeps it
			// cheap — only files that actually changed are re-read.
			const takenAt = new Date().toISOString();
			const previousModes = this.sessionModes.get(sessionId) ?? null;
			const [scan, headsNow] = await Promise.all([
				this.scanTree(projectPath, previousTree),
				readRepoHeads(projectPath).catch(() => new Map() as RepoHeads)
			]);
			const currentTree = scan.tree;
			this.announceSkippedFolders(projectId, projectPath, scan.skipped);
			const sessionChanges = withModes(diffTrees(previousTree, currentTree), previousModes, scan.modes);
			if (!previousModes) {
				// The view before the turn is from a version that followed links: a link
				// only looks different now.
				for (const [filepath, change] of Object.entries(sessionChanges)) {
					if (change.newMode === 'link') delete sessionChanges[filepath];
				}
			}

			// A disk diff sees every writer. Take out what is not this turn's.
			if (turn) {
				const unseen = new Set(turn.unseen);
				for (const [filepath, change] of Object.entries(sessionChanges)) {
					if (!change.oldHash && coveredBy(unseen, filepath)) delete sessionChanges[filepath];
				}
			}
			if (turn && Object.keys(sessionChanges).length > 0) {
				const git = await attributeGitChanges(projectPath, turn.heads, turn.startedAt, sessionChanges);
				for (const filepath of git.explained) delete sessionChanges[filepath];
				for (const [filepath, oldHash] of git.rebased) {
					if (oldHash === sessionChanges[filepath].newHash) delete sessionChanges[filepath];
					else sessionChanges[filepath].oldHash = oldHash;
				}

				// The user's own writes and another chat's work are not this turn's, but
				// they did change the files under this chat: written down as such.
				const outside = splitOwnWrites(sessionChanges, turn.ownWrites);
				const { foreign, unsure } = await this.attributeWrites(sessionId, turn, sessionChanges);
				for (const filepath of foreign) {
					outside[filepath] = sessionChanges[filepath];
					delete sessionChanges[filepath];
				}
				for (const filepath of unsure) sessionChanges[filepath] = { ...sessionChanges[filepath], unsure: true };
				fileHistoryQueries.addOutsideChanges(sessionId, new Date(turn.startedAt).toISOString(), outside);

				if (git.explained.size > 0 || git.rebased.size > 0) {
					debug.log('snapshot', `Git accounts for ${git.explained.size} file(s), ${git.rebased.size} re-based`);
				}
			}

			// The next turn re-takes its own baseline; this keeps getBaselineHash
			// honest in between, and is the view the next one is compared with to
			// find what changed outside the chat meanwhile.
			this.rememberTree(sessionId, scan, headsNow, takenAt);
			const uncovered = turn ? await this.uncoveredChanges(turn, scan) : [];

			// No changes vs the baseline → reuse the existing head snapshot.
			if (Object.keys(sessionChanges).length === 0 && uncovered.length === 0 && previousSnapshot) {
				debug.log('snapshot', 'No file changes detected (full scan), skipping snapshot');
				return previousSnapshot;
			}

			// Calculate line-level file change stats
			const fileStats = await this.calculateChangeStats(sessionChanges);

			const metadata: SnapshotMetadata = {
				totalFiles: Object.keys(currentTree).length,
				totalSize: 0,
				capturedAt: new Date().toISOString(),
				snapshotType: 'delta',
				deltaSize: Object.keys(sessionChanges).length,
				storageFormat: 'blob-store',
				...(uncovered.length > 0 && { uncovered })
			};

			const snapshotId = `snapshot_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

			const dbSnapshot = snapshotQueries.createSnapshot({
				id: snapshotId,
				message_id: messageId,
				session_id: sessionId,
				project_id: projectId,
				files_snapshot: {},
				project_metadata: metadata,
				snapshot_type: 'delta',
				parent_snapshot_id: previousSnapshot?.id,
				delta_changes: {},
				files_changed: fileStats.filesChanged,
				insertions: fileStats.insertions,
				deletions: fileStats.deletions,
				tree_hash: undefined,
				session_changes: sessionChanges
			});

			const changesCount = Object.keys(sessionChanges).length;
			debug.log('snapshot', `Snapshot captured: ${changesCount} changes - ${fileStats.filesChanged} files, +${fileStats.insertions}/-${fileStats.deletions} lines`);
			return dbSnapshot;
		} catch (error) {
			debug.error('snapshot', 'Error capturing snapshot:', error);
			throw new Error(`Failed to capture snapshot: ${error}`);
		}
	}

	// ========================================================================
	// Restore
	// ========================================================================

	/**
	 * What restoring to `target` does to the files (restore-plan.ts), for the
	 * dialog. `withDeleted` adds the files deleted outside the chat since.
	 */
	previewRestore(projectPath: string, sessionId: string, target: RestoreTarget, withDeleted = false): Promise<RestorePreview> {
		return this.enqueue(sessionId, async () => {
			await this.requireFolder(projectPath);
			await this.catchUpOutside(projectPath, sessionId);
			const { items, deleted, current, uncovered } = await this.planFor(projectPath, sessionId, target, withDeleted);
			await this.countLines(items.slice(0, MAX_COUNTED_ITEMS), current, target.leaving.length > 0);
			return previewOf(items, { deleted, uncovered, historyCleared: target.historyCleared === true });
		});
	}

	/**
	 * Restore the files to `target`: of the AI's changes since, those `choice`
	 * picks are undone (their defaults without one). Returns what it did and,
	 * for an undo, what every file it touched held before and after. Throws,
	 * with nothing changed, when not one of the files could be put back.
	 */
	restoreSessionScoped(
		projectPath: string,
		sessionId: string,
		target: RestoreTarget,
		choice?: RestoreChoice
	): Promise<{ outcome: RestoreOutcome; previous: Map<string, OwnWrite> }> {
		// Queued with the session's captures: a restore rewrites the tree a
		// capture still scanning would otherwise record as the turn's work.
		return this.enqueue(sessionId, async () => {
			await this.requireFolder(projectPath);
			await this.catchUpOutside(projectPath, sessionId);
			const chosenPaths = choice?.paths ? new Set(choice.paths) : null;
			const { items, deleted, current, modes, moves, goneModes, since } = await this.planFor(projectPath, sessionId, target, chosenPaths !== null);

			const chosen = items.filter((item) => isChosen(item, choice, chosenPaths));
			const back = deleted.filter((item) => chosenPaths?.has(item.path));
			const writes = new Map<string, EntryWrite>();
			for (const { path: filepath, targetHash: hash } of chosen) {
				const move = moves.get(filepath);
				writes.set(filepath, { hash, mode: move?.targetMode, replaces: move?.expectedMode });
			}
			for (const { path: filepath, targetHash: hash } of back) writes.set(filepath, { hash, mode: goneModes.get(filepath) });
			const { done, failed } = await this.writeFiles(projectPath, writes, since);
			if (writes.size > 0 && done.size === 0) {
				throw new Error(`Nothing was changed: ${failed.length === 1 ? `${failed[0]} could not be written` : `none of the ${failed.length} files could be written`}.`);
			}

			const previous = new Map<string, OwnWrite>();
			for (const filepath of done) {
				const { hash, mode } = writes.get(filepath)!;
				previous.set(filepath, { before: current.get(filepath) ?? '', after: hash, beforeMode: modes.get(filepath), afterMode: mode });
			}
			this.announceOwnWrites(projectPath, sessionId, previous);

			// Re-take the baseline from actual disk state: files already at their
			// expected state were skipped, and after a server restart there is no
			// baseline at all. A partial one would compute oldHash='' for every
			// file it misses, and a later restore would delete those files.
			await this.rescanBaseline(projectPath, sessionId);

			debug.log('snapshot', `Restore complete: ${done.size} written, ${failed.length} failed, ${items.length - chosen.length} left as they are`);
			return {
				outcome: {
					filesRestored: done.size,
					broughtBack: back.filter((item) => done.has(item.path)).length,
					kept: items.length - chosen.length,
					failed
				},
				previous
			};
		});
	}

	/** Files taken back on their own, by the last message that had changed them. */
	fileUndosByMessage(sessionId: string): Map<string, SessionScopedChanges> {
		const byMessage = new Map<string, SessionScopedChanges>();
		for (const row of fileHistoryQueries.getFileUndos(sessionId)) {
			const changes = byMessage.get(row.message_id) ?? {};
			changes[row.path] = { oldHash: row.expected, newHash: row.target, ...(row.target_mode !== null && { newMode: row.target_mode }) };
			byMessage.set(row.message_id, changes);
		}
		return byMessage;
	}

	/**
	 * Put single files back to before the turns in `target`, leaving the chat
	 * where it is, by the same rules as a restore: a file that is no longer as
	 * the AI left it is only touched once `confirmed`.
	 */
	undoFiles(projectPath: string, sessionId: string, target: RestoreTarget & { only: Set<string> }, confirmed: boolean): Promise<FileUndoResult> {
		return this.enqueue(sessionId, async () => {
			await this.requireFolder(projectPath);
			await this.catchUpOutside(projectPath, sessionId);
			const { items, moves, current, modes, since } = await this.planFor(projectPath, sessionId, target, false);
			if (moves.size === 0) throw new Error('This chat has no record of that file any more.');
			if (items.some((item) => item.state === 'unavailable')) {
				throw new Error('Its earlier version is no longer stored, or the file cannot be written.');
			}
			const reason = items.find((item) => item.state !== 'ready')?.state;
			if (reason && !confirmed) return { done: false, reason };

			const writes = new Map<string, EntryWrite>();
			for (const { path: filepath, targetHash: hash } of items) {
				const move = moves.get(filepath);
				writes.set(filepath, { hash, mode: move?.targetMode, replaces: modes.get(filepath) ?? move?.expectedMode });
			}
			const { done, failed } = await this.writeFiles(projectPath, writes, since);
			this.announceOwnWrites(projectPath, sessionId, new Map([...done].map((filepath) =>
				[filepath, { before: current.get(filepath) ?? '', after: writes.get(filepath)!.hash }])));

			const changedBy = new Map<string, string>();
			const order = new Map(target.leaving.map((id, i) => [id, i]));
			for (const snap of snapshotQueries.getBySessionId(sessionId)) {
				if (!order.has(snap.message_id)) continue;
				for (const filepath of Object.keys(parseChanges(snap.session_changes))) {
					const last = changedBy.get(filepath);
					if (!last || order.get(last)! < order.get(snap.message_id)!) changedBy.set(filepath, snap.message_id);
				}
			}
			const undoneAt = Date.now();
			fileHistoryQueries.saveFileUndos(sessionId, [...moves].filter(([filepath]) => !failed.includes(filepath)).map(([filepath, move]) => ({
				message_id: changedBy.get(filepath)!,
				path: filepath,
				expected: move.expected,
				target: move.target,
				target_mode: move.targetMode ?? null,
				replaced: current.get(filepath) ?? '',
				replaced_mode: modes.get(filepath) ?? null,
				undone_at: undoneAt
			})));
			await this.rescanBaseline(projectPath, sessionId);
			if (failed.length > 0) throw new Error(`${failed.join(' and ')} could not be written.`);
			return { done: true };
		});
	}

	/** Take back undoing single files. One that changed since keeps its new content. */
	redoFiles(projectPath: string, sessionId: string, paths: Set<string>): Promise<{ kept: string[] }> {
		return this.enqueue(sessionId, async () => {
			await this.requireFolder(projectPath);
			await this.catchUpOutside(projectPath, sessionId);
			// The latest undo of each file; rows come oldest first.
			const rows = new Map(fileHistoryQueries.getFileUndos(sessionId).filter((row) => paths.has(row.path)).map((row) => [row.path, row]));
			const { hashes: current } = await this.currentEntries(projectPath, new Set(rows.keys()));
			const kept: string[] = [];
			const writes = new Map<string, EntryWrite>();
			let since = Date.now();
			for (const [filepath, row] of rows) {
				if (current.get(filepath) === row.replaced) continue;
				if (current.get(filepath) !== row.target) kept.push(filepath);
				else writes.set(filepath, { hash: row.replaced, mode: row.replaced_mode ?? undefined, replaces: row.target_mode ?? undefined });
				since = Math.min(since, row.undone_at);
			}
			const { done, failed } = await this.writeFiles(projectPath, writes, since);
			this.announceOwnWrites(projectPath, sessionId, new Map([...done].map((filepath) =>
				[filepath, { before: current.get(filepath) ?? '', after: writes.get(filepath)!.hash }])));
			const left = new Set([...kept, ...failed]);
			for (const [filepath, row] of rows) if (!left.has(filepath)) fileHistoryQueries.removeFileUndo(sessionId, row.message_id, filepath);
			await this.rescanBaseline(projectPath, sessionId);
			return { kept: [...left] };
		});
	}

	/** Keep what a restore replaced, so the user can take the restore back — after a restart too. */
	rememberUndo(sessionId: string, record: RestoreUndo): void {
		this.undoRecords.set(sessionId, record);
		try {
			fileHistoryQueries.saveRestoreUndo(sessionId, JSON.stringify({ ...record, files: [...record.files] }));
		} catch (error) {
			debug.warn('snapshot', 'Could not store the undo of a restore:', error);
		}
	}

	/** The last restore of this session, while it can still be undone. */
	peekUndo(sessionId: string): RestoreUndo | null {
		const held = this.undoRecords.get(sessionId);
		if (held) return held;
		const stored = fileHistoryQueries.getRestoreUndo(sessionId);
		if (!stored) return null;
		try {
			const record = JSON.parse(stored) as Omit<RestoreUndo, 'files'> & { files: Array<[string, OwnWrite]> };
			return { ...record, files: new Map(record.files) };
		} catch {
			return null;
		}
	}

	private forgetUndo(sessionId: string): void {
		this.undoRecords.delete(sessionId);
		fileHistoryQueries.removeRestoreUndo(sessionId);
	}

	/**
	 * Put back every file the last restore replaced, except one that changed
	 * since — that is new work, and it stays. The caller moves HEAD.
	 */
	undoRestoreFiles(projectPath: string, sessionId: string, record: RestoreUndo): Promise<{ filesRestored: number; kept: string[] }> {
		return this.enqueue(sessionId, async () => {
			await this.requireFolder(projectPath);
			const { hashes: current } = await this.currentEntries(projectPath, new Set(record.files.keys()));
			const kept: string[] = [];
			const writes = new Map<string, EntryWrite>();
			for (const [filepath, { before, after, beforeMode, afterMode }] of record.files) {
				const now = current.get(filepath);
				if (now === before) continue;
				if (now === after) writes.set(filepath, { hash: before, mode: beforeMode, replaces: afterMode });
				else kept.push(filepath);
			}
			const { done, failed } = await this.writeFiles(projectPath, writes, record.at);
			this.forgetUndo(sessionId);
			this.announceOwnWrites(projectPath, sessionId, new Map([...done].map((filepath) =>
				[filepath, { before: current.get(filepath) ?? '', after: writes.get(filepath)!.hash }])));
			await this.rescanBaseline(projectPath, sessionId);
			return { filesRestored: done.size, kept: [...kept, ...failed] };
		});
	}

	/** Other chats at work in the same folder must not take a restore's writes for theirs. */
	private announceOwnWrites(projectPath: string, sessionId: string, writes: Map<string, OwnWrite>): void {
		const turns = [...this.activeTurns.entries()].filter(([id]) => id !== sessionId).map(([, turn]) => turn);
		if (turns.length === 0) return;
		for (const [filepath, write] of writes) this.addOwnWrite(turns, path.join(projectPath, filepath), write);
	}

	/** Without its folder every file of a project looks deleted, and "restoring" them builds a hollow copy. */
	private async requireFolder(projectPath: string): Promise<void> {
		const stat = await fs.stat(projectPath).catch(() => null);
		if (!stat?.isDirectory()) throw new Error(`The project folder is not available: ${projectPath}`);
	}

	/** Bring the saved view up to the disk, writing down what changed meanwhile. */
	private async catchUpOutside(projectPath: string, sessionId: string): Promise<void> {
		// A running turn owns what changes now; its capture sorts it out.
		if (this.activeTurns.has(sessionId)) return;
		await this.recoverInterrupted(sessionId);
		await this.rescanBaseline(projectPath, sessionId, true);
	}

	private async planFor(
		projectPath: string,
		sessionId: string,
		target: RestoreTarget,
		withDeleted: boolean
	): Promise<{
		items: RestoreItem[];
		deleted: DeletedItem[];
		moves: Map<string, FileMove>;
		/** Hash and mode of each file on disk now. */
		current: Map<string, string>;
		modes: Map<string, FileMode>;
		goneModes: Map<string, FileMode>;
		uncovered: UncoveredChange[];
		/** When the first of the turns being left began (epoch ms). */
		since: number;
	}> {
		const snapshots = snapshotQueries.getBySessionId(sessionId);
		const changesOf = (messageIds: string[]) => {
			const order = new Map(messageIds.map((id, i) => [id, i]));
			return snapshots
				.filter((snap) => order.has(snap.message_id))
				.sort((a, b) => order.get(a.message_id)! - order.get(b.message_id)!);
		};
		const leaving = changesOf(target.leaving);
		const undos = this.fileUndosByMessage(sessionId);
		const steps = (snaps: typeof leaving, onlyBetween: boolean) => withFileUndos(
			snaps.map((snap) => parseChanges(snap.session_changes)),
			snaps.map((snap) => undos.get(snap.message_id)),
			onlyBetween
		);
		const moves = fileMoves(steps(leaving, true), steps(changesOf(target.entering), false));
		if (target.only) for (const filepath of [...moves.keys()]) if (!target.only.has(filepath)) moves.delete(filepath);

		const gone = new Map<string, string>();
		const goneModes = new Map<string, FileMode>();
		if (withDeleted) {
			for (const row of fileHistoryQueries.getOutsideChangesFrom(sessionId, target.time)) {
				for (const [filepath, change] of Object.entries(row.changes)) {
					// The first change from the target on says what the file was then.
					if (moves.has(filepath) || gone.has(filepath)) continue;
					gone.set(filepath, change.oldHash);
					if (change.oldMode !== undefined) goneModes.set(filepath, change.oldMode);
				}
			}
		}

		const { hashes: current, modes } = await this.currentEntries(projectPath, new Set([...moves.keys(), ...gone.keys()]));

		const unavailable = new Set<string>();
		await forEachConcurrently([...moves], SCAN_CONCURRENCY, async ([filepath, move]) => {
			if (current.get(filepath) === move.target) return;
			if (move.target && !(await blobStore.isReadable(move.target))) unavailable.add(filepath);
			else if (!(await this.isWritable(projectPath, filepath))) unavailable.add(filepath);
		});

		const asLeft = new Map([...moves]
			.filter(([filepath, move]) => !move.forward && current.get(filepath) === move.expected)
			.map(([filepath, move]) => [filepath, move.expected]));
		const since = leaving.length > 0
			? Date.parse(messageQueries.getById(leaving[0].message_id)?.created_at ?? leaving[0].created_at)
			: 0;
		const committed = asLeft.size > 0 ? await committedPaths(projectPath, asLeft, since) : new Set<string>();
		const items = planRestore({ moves, current, committed, unavailable });

		const missing = [...gone].filter(([filepath, hash]) => hash && current.get(filepath) === '').map(([filepath]) => filepath);
		const byOthers = this.otherChatPaths(sessionId, target.time, new Set(missing));
		const inGit = await pathsGitCanRestore(projectPath, new Map(missing.map((filepath) => [filepath, gone.get(filepath)!])));
		const deleted = missing.filter((filepath) => !byOthers.has(filepath)).sort((a, b) => a.localeCompare(b)).map((filepath) => ({
			path: filepath,
			inGit: inGit.has(filepath),
			checked: !inGit.has(filepath),
			targetHash: gone.get(filepath)!
		}));
		debug.log('snapshot', `Restore plan: ${RESTORE_STATES.map((state) => `${items.filter((item) => item.state === state).length} ${state}`).join(', ')}`);

		const uncovered = new Map<string, UncoveredChange>();
		for (const snap of leaving) {
			for (const change of parseUncovered(snap.project_metadata)) uncovered.set(change.path, change);
		}
		return { items, deleted, moves, current, modes, goneModes, uncovered: [...uncovered.values()], since };
	}

	/** Fill in what the AI's change of each file added and removed. */
	private async countLines(items: RestoreItem[], current: Map<string, string>, undoing: boolean): Promise<void> {
		await forEachConcurrently(items, 8, async (item) => {
			const now = current.get(item.path);
			if (now === undefined) return;
			const stats = await (undoing ? blobLineStats(item.targetHash, now) : blobLineStats(now, item.targetHash)).catch(() => null);
			if (!stats || stats.isBinary || !stats.contentAvailable) return;
			item.insertions = stats.insertions;
			item.deletions = stats.deletions;
		});
	}

	/** Files another chat in the same copy of the project changed after `since`. */
	private otherChatPaths(sessionId: string, since: string, candidates: Set<string>): Set<string> {
		const found = new Set<string>();
		const session = sessionQueries.getById(sessionId);
		if (!session || candidates.size === 0) return found;
		for (const snap of this.getAllProjectSnapshots(session.project_id, session.worktree_id ?? null)) {
			if (snap.session_id === sessionId || snap.created_at <= since) continue;
			for (const filepath of Object.keys(parseChanges(snap.session_changes))) {
				if (candidates.has(filepath)) found.add(filepath);
			}
		}
		return found;
	}

	/** Each file as it is on disk now; hash '' when absent, left out when unreadable. */
	private async currentEntries(
		projectPath: string,
		paths: Set<string>
	): Promise<{ hashes: Map<string, string>; modes: Map<string, FileMode> }> {
		const current = new Map<string, string>();
		const modes = new Map<string, FileMode>();
		// Two names that differ only in letter case are one file on many disks:
		// which of them exists is then a question for the folder's listing.
		const spellings = new Map<string, number>();
		for (const filepath of paths) spellings.set(filepath.toLowerCase(), (spellings.get(filepath.toLowerCase()) ?? 0) + 1);

		await forEachConcurrently([...paths], SCAN_CONCURRENCY, async (filepath) => {
			const fullPath = path.join(projectPath, filepath);
			try {
				if ((spellings.get(filepath.toLowerCase()) ?? 0) > 1 && !(await this.isSpelledSo(projectPath, filepath))) {
					current.set(filepath, '');
					return;
				}
				// Through the blob store, so the content is kept for an undo. A folder
				// where the file was: the file itself is gone.
				const entry = await readEntry(fullPath);
				current.set(filepath, entry?.hash ?? '');
				if (entry?.mode !== undefined) modes.set(filepath, entry.mode);
			} catch (error) {
				if (isMissingFile(error)) current.set(filepath, '');
				else debug.warn('snapshot', `Could not read ${filepath}; leaving it as it is:`, error);
			}
		});
		return { hashes: current, modes };
	}

	/** Whether every part of the path exists under exactly this spelling. */
	private async isSpelledSo(projectPath: string, filepath: string): Promise<boolean> {
		let dir = projectPath;
		for (const part of filepath.split('/')) {
			if (!(await fs.readdir(dir).catch(() => [] as string[])).includes(part)) return false;
			dir = path.join(dir, part);
		}
		return true;
	}

	/** Whether a file can be replaced, created or removed where it is. */
	private async isWritable(projectPath: string, filepath: string): Promise<boolean> {
		const fullPath = path.join(projectPath, filepath);
		const can = (target: string) => fs.access(target, fs.constants.W_OK).then(() => true, () => false);
		const stat = await fs.lstat(fullPath).catch(() => null);
		if (stat?.isFile() && !(await can(fullPath))) return false;
		let dir = path.dirname(fullPath);
		while (dir !== projectPath && dir.startsWith(projectPath + path.sep)) {
			// A file standing where a folder has to go is dealt with when writing.
			if ((await fs.stat(dir).catch(() => null))?.isDirectory()) break;
			dir = path.dirname(dir);
		}
		return can(dir);
	}

	/**
	 * Write each file's content ('' = remove it, and any folder that leaves
	 * empty). Removals go first: a file may have to go back where a folder is
	 * now, or under a name that differs only in letter case. Folders older than
	 * `since` (epoch ms) stay, empty or not.
	 */
	private async writeFiles(projectPath: string, writes: Map<string, EntryWrite>, since: number): Promise<{ done: Set<string>; failed: string[] }> {
		const done = new Set<string>();
		const failed: string[] = [];
		const ordered = [...writes].sort(([, a], [, b]) => Number(!!a.hash) - Number(!!b.hash));
		for (const [filepath, write] of ordered) {
			const fullPath = path.join(projectPath, filepath);
			try {
				if (write.hash) {
					await fs.mkdir(path.dirname(fullPath), { recursive: true });
					await writeEntry(fullPath, write);
				} else {
					await fs.rm(fullPath, { force: true });
					await removeEmptyParents(projectPath, path.dirname(fullPath), since);
				}
				done.add(filepath);
			} catch (error) {
				debug.warn('snapshot', `Could not restore ${filepath}:`, error);
				failed.push(filepath);
			}
		}
		return { done, failed };
	}

	private getAllProjectSnapshots(projectId: string, worktreeId: string | null): MessageSnapshot[] {
		const db = getDatabase();
		return db.prepare(`
			SELECT s.* FROM message_snapshots s
			JOIN chat_sessions c ON c.id = s.session_id
			WHERE c.project_id = ? AND (s.is_deleted IS NULL OR s.is_deleted = 0)
				AND COALESCE(c.worktree_id, '') = ?
			ORDER BY s.created_at ASC
		`).all(projectId, worktreeId ?? '') as MessageSnapshot[];
	}


	// ========================================================================
	// Helpers
	// ========================================================================

	/**
	 * Line-level change stats for a turn's changed files.
	 *
	 * Counted through the same `buildTurnFiles` + `blobLineStats` every other
	 * surface reads, so the numbers stored on the row are the ones the Changes
	 * tab shows — and counting here, at capture, is what puts each pair in the
	 * cache before anyone opens the chat.
	 */
	private async calculateChangeStats(
		sessionChanges: SessionScopedChanges
	): Promise<{ filesChanged: number; insertions: number; deletions: number }> {
		return summariseTurnFiles(await buildTurnFiles(sessionChanges, blobLineStats, blobFingerprints));
	}

	/**
	 * Get all blob hashes from the in-memory baseline for a session.
	 * Must be called BEFORE clearSessionBaseline.
	 */
	getSessionBaselineHashes(sessionId: string): Set<string> {
		const baseline = this.sessionBaselines.get(sessionId);
		if (!baseline) return new Set();
		return new Set(Object.values(baseline));
	}

	/**
	 * Get all blob hashes from ALL in-memory baselines (all active sessions).
	 * Used to protect blobs still needed by other sessions during cleanup.
	 */
	getAllBaselineHashes(): Set<string> {
		const hashes = new Set<string>();
		for (const baseline of this.sessionBaselines.values()) {
			for (const hash of Object.values(baseline)) {
				hashes.add(hash);
			}
		}
		// What an undo would put back.
		for (const record of this.undoRecords.values()) {
			for (const { before } of record.files.values()) if (before) hashes.add(before);
		}
		return hashes;
	}

	/**
	 * Clean up session baseline cache when session is no longer active.
	 */
	clearSessionBaseline(sessionId: string): void {
		this.sessionBaselines.delete(sessionId);
		this.sessionModes.delete(sessionId);
		this.activeTurns.delete(sessionId);
		this.undoRecords.delete(sessionId);
	}
}

// Export singleton instance
export const snapshotService = SnapshotService.getInstance();

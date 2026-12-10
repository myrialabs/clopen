/**
 * Snapshot Service for Time Travel Feature (v2 - Session-Scoped)
 *
 * Architecture:
 * - Turn baseline: full scan at the start of EVERY turn (blob-stored)
 * - Per-checkpoint delta: files that changed during the turn, minus what git
 *   (see git-attribution.ts) and other chats in the same workspace account for
 * - Session-scoped restore: bidirectional (forward + backward) using session_changes
 * - Cross-session conflict detection: warns when restoring would affect other sessions' changes
 *
 * Storage:
 * - Blob store: ~/.clopen/snapshots/blobs/ (content-addressable, deduped, gzipped)
 * - DB: lightweight metadata + session_changes JSON
 */

import fs from 'fs/promises';
import path from 'path';
import { snapshotQueries, sessionQueries, fileHistoryQueries, type SessionFileTree } from '../database/queries';
import { getDatabase } from '../database/index';
import { blobStore, type TreeMap } from './blob-store';
import { scanSnapshotFiles } from './gitignore';
import { CheckpointRules, CLOPENIGNORE_FILE, MAX_IGNORED_FILES } from './checkpoint-rules';
import { ws } from '$backend/utils/ws';
import { attributeGitChanges, readRepoHeads, trackedPaths, type RepoHeads } from './git-attribution';
import { planRestore, previewOf, isChosen, type RestorePlan } from './restore-plan';
import type { RestoreChoice, RestoreOutcome, RestorePreview } from '$shared/types/restore';
import { TurnActivity, type ObservedOutput } from './turn-activity';
import { fileWatcher } from '../files/file-watcher';
import type { MessageSnapshot, SessionScopedChanges } from '$shared/types/database/schema';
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
}

// Maximum file size to include (5MB)
const MAX_FILE_SIZE = 5 * 1024 * 1024;

/** Where a restore goes: the checkpoint, its branch path, and when that point was. */
export interface RestoreTarget {
	/** Checkpoint message id; null for before the first message. */
	checkpointId: string | null;
	/** Checkpoint path root → target, for branch-aware restore. */
	path?: string[];
	/** When the target turn ended (ISO); '' for before the first message. */
	time: string;
	/** When the turn HEAD sits on ended (ISO); '' when HEAD is at the start. */
	headTime: string;
}

/** What the last restore replaced, kept so it can be taken back. */
export interface RestoreUndo {
	/** HEAD before the restore; null when it was at the start. */
	previousHead: string | null;
	/** Path → content before the restore ('' = the file did not exist). */
	files: Map<string, string>;
}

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

/** Remove `dir` and its parents while they are empty, never `root` itself. */
async function removeEmptyParents(root: string, dir: string): Promise<void> {
	let current = dir;
	while (current.startsWith(root + path.sep) && current !== root) {
		try {
			if ((await fs.readdir(current)).length > 0) return;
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

export class SnapshotService {
	private static instance: SnapshotService;

	/**
	 * Per-session tree: sessionId → TreeMap. Re-taken at the start of every
	 * turn, and after each capture and restore.
	 */
	private sessionBaselines = new Map<string, TreeMap>();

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
	): Promise<{ tree: TreeMap; skipped: string[] }> {
		const scan = await scanSnapshotFiles(root, { pruneGenerated: true, checkpoint: await CheckpointRules.load(root) });
		if (scan.incomplete.includes('')) {
			throw new Error(`Could not list the files of ${root}`);
		}

		const tree: TreeMap = {};

		if (scan.incomplete.length > 0) {
			for (const [filepath, hash] of Object.entries(previous)) {
				if (scan.incomplete.some((dir) => filepath.startsWith(dir))) tree[filepath] = hash;
			}
		}

		await forEachConcurrently(scan.files, SCAN_CONCURRENCY, async (filepath) => {
			const relativePath = path.relative(root, filepath).replace(/\\/g, '/');
			try {
				const stat = await fs.stat(filepath);
				if (!stat.isFile()) return;
				if (stat.size > MAX_FILE_SIZE) {
					if (previous[relativePath]) tree[relativePath] = previous[relativePath];
					return;
				}

				const result = await blobStore.hashFile(filepath);
				tree[relativePath] = result.hash;
			} catch (error) {
				if (isMissingFile(error)) return;
				if (previous[relativePath]) tree[relativePath] = previous[relativePath];
			}
		});

		const unlisted = Object.keys(previous).filter((relativePath) => !(relativePath in tree));
		await forEachConcurrently(unlisted, SCAN_CONCURRENCY, async (relativePath) => {
			try {
				const stat = await fs.stat(path.join(root, relativePath));
				if (stat.isFile()) tree[relativePath] = previous[relativePath];
			} catch (error) {
				// Unreadable is not gone.
				if (!isMissingFile(error)) tree[relativePath] = previous[relativePath];
			}
		});

		return { tree, skipped: scan.skipped };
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
	): Promise<{ tree: TreeMap; heads: RepoHeads } | null> {
		try {
			const known = fileHistoryQueries.getTree(sessionId);
			const takenAt = new Date().toISOString();
			const [heads, { tree }] = await Promise.all([
				readRepoHeads(projectPath).catch((error) => {
					debug.warn('snapshot', 'Could not read repository HEADs:', error);
					return new Map() as RepoHeads;
				}),
				this.scanTree(projectPath, this.sessionBaselines.get(sessionId) ?? known?.tree ?? {})
			]);
			if (recordOutside && known) await this.recordOutsideChanges(projectPath, sessionId, known, tree);
			this.rememberTree(sessionId, tree, heads, takenAt);
			debug.log('snapshot', `Session baseline taken: ${Object.keys(tree).length} files for session ${sessionId}`);
			return { tree, heads };
		} catch (error) {
			debug.error('snapshot', 'Error taking session baseline:', error);
			return null;
		}
	}

	private rememberTree(sessionId: string, tree: TreeMap, heads: RepoHeads, takenAt: string): void {
		this.sessionBaselines.set(sessionId, tree);
		try {
			fileHistoryQueries.saveTree(sessionId, { tree, heads: [...heads], takenAt });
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
		tree: TreeMap
	): Promise<void> {
		const changes = diffTrees(known.tree, tree);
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
		const saved = fileHistoryQueries.getTree(sessionId)?.tree;
		if (saved) {
			this.sessionBaselines.set(sessionId, saved);
			return saved;
		}
		return (await this.rescanBaseline(projectPath, sessionId))?.tree ?? {};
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
			const worktreeId = sessionQueries.getById(sessionId)?.worktree_id ?? null;
			const startedAt = Date.now();
			// A new turn moves on from the last restore: undoing it now would
			// throw away what this turn is about to do.
			this.undoRecords.delete(sessionId);
			const view = await this.rescanBaseline(projectPath, sessionId, true);
			const heads = view?.heads ?? new Map() as RepoHeads;
			this.activeTurns.set(sessionId, {
				root: projectPath,
				projectId,
				worktreeId,
				scopeKey: makeScopeKey(projectId, worktreeId),
				startedAt,
				heads,
				activity: new TurnActivity(startedAt)
			});
		});
	}

	/** Feed a running turn's engine output, to learn when its tools ran. */
	observeEngineOutput(sessionId: string, output: ObservedOutput): void {
		this.activeTurns.get(sessionId)?.activity.observe(output);
	}

	/** Close a turn that will not be captured (it failed before it began). */
	async endTurn(sessionId: string): Promise<void> {
		await this.enqueue(sessionId, async () => {
			this.finishTurn(sessionId);
		});
	}

	private finishTurn(sessionId: string): void {
		const turn = this.activeTurns.get(sessionId);
		if (!turn) return;
		this.activeTurns.delete(sessionId);

		// The dirty set feeds every running turn's live indicators in this
		// workspace, so it is only cleared once none is left running.
		const othersRunning = Array.from(this.activeTurns.values()).some((t) => t.scopeKey === turn.scopeKey);
		if (!othersRunning) fileWatcher.clearDirtyFiles(turn.scopeKey);
	}

	/**
	 * Changes another chat in the same workspace can account for.
	 *
	 * Two chats running in one folder both see every write. A change is handed
	 * to the other chat when the other one already recorded the exact same
	 * result since this turn began, or when it was written while one of the
	 * other chat's tools was running and none of this turn's was. When both or
	 * neither were running, the first capture keeps it — there is nothing
	 * better to go on, and it is still counted only once.
	 *
	 * Only consulted when another chat shares the workspace; alone, a turn
	 * owns everything it sees and this costs nothing.
	 */
	private async foreignChanges(
		sessionId: string,
		turn: TurnState,
		changes: SessionScopedChanges
	): Promise<Set<string>> {
		const foreign = new Set<string>();
		const paths = Object.keys(changes);
		if (paths.length === 0) return foreign;

		const others = Array.from(this.activeTurns.entries())
			.filter(([id, other]) => id !== sessionId && other.scopeKey === turn.scopeKey)
			.map(([, other]) => other);

		const claimed = new Map<string, Set<string>>();
		for (const row of this.getScopeSnapshotsSince(turn, sessionId)) {
			if (!row.session_changes) continue;
			try {
				const settled = JSON.parse(row.session_changes) as SessionScopedChanges;
				for (const [filepath, change] of Object.entries(settled)) {
					const hashes = claimed.get(filepath) ?? new Set<string>();
					hashes.add(change.newHash);
					claimed.set(filepath, hashes);
				}
			} catch { /* skip malformed */ }
		}

		for (const filepath of paths) {
			if (claimed.get(filepath)?.has(changes[filepath].newHash)) {
				foreign.add(filepath);
				continue;
			}
			if (others.length === 0) continue;

			const writtenAt = await this.changeTime(turn, filepath, changes[filepath]);
			if (writtenAt === undefined) continue;
			const mine = turn.activity.wasRunningAt(writtenAt);
			const theirs = others.some((other) => other.activity.wasRunningAt(writtenAt));
			if (theirs && !mine) foreign.add(filepath);
		}
		return foreign;
	}

	/**
	 * When a change happened (epoch ms), or undefined when nothing says.
	 *
	 * A file still on disk carries its modification time. A deleted one does
	 * not, so the watcher's record of the event is used, and failing that the
	 * nearest surviving directory's mtime — removing an entry updates it.
	 */
	private async changeTime(
		turn: TurnState,
		filepath: string,
		change: SessionScopedChanges[string]
	): Promise<number | undefined> {
		if (change.newHash) {
			try {
				return (await fs.stat(path.join(turn.root, filepath))).mtimeMs;
			} catch {
				return undefined;
			}
		}

		const seen = fileWatcher.getLastChangeAt(turn.scopeKey, filepath);
		if (seen !== undefined) return seen;

		let dir = path.dirname(filepath);
		while (true) {
			try {
				return (await fs.stat(path.join(turn.root, dir === '.' ? '' : dir))).mtimeMs;
			} catch {
				if (dir === '.' || dir === '') return undefined;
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
			WHERE s.project_id = ? AND s.session_id != ? AND s.created_at >= ?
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
				const stat = await fs.stat(fullPath);
				if (stat.size > MAX_FILE_SIZE) continue;

				const result = await blobStore.hashFile(fullPath);
				if (result.hash !== oldHash) {
					changes[relativePath] = { oldHash, newHash: result.hash };
				}
			} catch (error) {
				// Gone from disk: a deletion when we knew the file, nothing otherwise
				// (a temp file the turn created and removed again). Unreadable is
				// not gone.
				if (oldHash && isMissingFile(error)) changes[relativePath] = { oldHash, newHash: '' };
			}
		}

		for (const filepath of await this.foreignChanges(sessionId, turn, changes)) {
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
			try {
				return await this.captureTurn(projectPath, projectId, sessionId, messageId);
			} finally {
				this.finishTurn(sessionId);
			}
		});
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
				return await this.captureTurn(projectPath, projectId, sessionId, messageId);
			} finally {
				this.finishTurn(sessionId);
				if (turn) {
					const startedAt = Date.now();
					// The tools still running are the new turn's: the boundary had none.
					this.activeTurns.set(sessionId, {
						...turn,
						startedAt,
						heads: this.savedHeads(sessionId) ?? turn.heads,
						activity: new TurnActivity(startedAt)
					});
				}
			}
		});
	}

	private async captureTurn(
		projectPath: string,
		projectId: string,
		sessionId: string,
		messageId: string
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
			const [{ tree: currentTree, skipped }, headsNow] = await Promise.all([
				this.scanTree(projectPath, previousTree),
				readRepoHeads(projectPath).catch(() => new Map() as RepoHeads)
			]);
			this.announceSkippedFolders(projectId, projectPath, skipped);
			const sessionChanges = diffTrees(previousTree, currentTree);

			// A disk diff sees every writer. Take out what is not this turn's.
			const turn = this.activeTurns.get(sessionId);
			if (turn && Object.keys(sessionChanges).length > 0) {
				const git = await attributeGitChanges(projectPath, turn.heads, turn.startedAt, sessionChanges);
				for (const filepath of git.explained) delete sessionChanges[filepath];
				for (const [filepath, oldHash] of git.rebased) {
					if (oldHash === sessionChanges[filepath].newHash) delete sessionChanges[filepath];
					else sessionChanges[filepath].oldHash = oldHash;
				}

				// Another chat's work is not this turn's, but it did change the files
				// under this chat: written down as such, a restore can offer it.
				const foreign: SessionScopedChanges = {};
				for (const filepath of await this.foreignChanges(sessionId, turn, sessionChanges)) {
					foreign[filepath] = sessionChanges[filepath];
					delete sessionChanges[filepath];
				}
				fileHistoryQueries.addOutsideChanges(sessionId, new Date(turn.startedAt).toISOString(), foreign);

				if (git.explained.size > 0 || git.rebased.size > 0) {
					debug.log('snapshot', `Git accounts for ${git.explained.size} file(s), ${git.rebased.size} re-based`);
				}
			}

			// The next turn re-takes its own baseline; this keeps getBaselineHash
			// honest in between, and is the view the next one is compared with to
			// find what changed outside the chat meanwhile.
			this.rememberTree(sessionId, currentTree, headsNow, takenAt);

			// No changes vs the baseline → reuse the existing head snapshot.
			if (Object.keys(sessionChanges).length === 0 && previousSnapshot) {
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
				storageFormat: 'blob-store'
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
	 * What restoring to `target` would ask the user about: every file that
	 * changed since then without this chat's AI doing it (restore-plan.ts).
	 * Whatever changed since the chat last looked is written down first.
	 */
	previewRestore(projectPath: string, sessionId: string, target: RestoreTarget): Promise<RestorePreview> {
		return this.enqueue(sessionId, async () => {
			await this.catchUpOutside(projectPath, sessionId);
			return previewOf((await this.planFor(projectPath, sessionId, target)).items);
		});
	}

	/**
	 * Restore the files to `target`: the AI's changes since are undone, and of
	 * the listed files, those `choice` picks (their defaults without one).
	 * Returns what it did and, for an undo, what every file it touched held.
	 */
	restoreSessionScoped(
		projectPath: string,
		sessionId: string,
		target: RestoreTarget,
		choice?: RestoreChoice
	): Promise<{ outcome: RestoreOutcome; previous: Map<string, string> }> {
		// Queued with the session's captures: a restore rewrites the tree a
		// capture still scanning would otherwise record as the turn's work.
		return this.enqueue(sessionId, async () => {
			try {
				await this.catchUpOutside(projectPath, sessionId);
				const plan = await this.planFor(projectPath, sessionId, target);

				const chosenPaths = choice?.paths ? new Set(choice.paths) : null;
				const writes = new Map(plan.apply);
				const outcome: RestoreOutcome = { filesRestored: 0, filesSkipped: 0, broughtBack: 0, removed: 0, reverted: 0 };
				for (const item of plan.items) {
					if (!isChosen(item, choice, chosenPaths)) {
						outcome.filesSkipped++;
						continue;
					}
					writes.set(item.path, item.targetHash);
					if (item.change === 'deleted') outcome.broughtBack++;
					else if (item.change === 'added') outcome.removed++;
					else outcome.reverted++;
				}

				const previous = new Map<string, string>();
				for (const filepath of writes.keys()) previous.set(filepath, plan.current.get(filepath) ?? '');

				const { written, failed } = await this.writeFiles(projectPath, writes);
				outcome.filesRestored = written;
				outcome.filesSkipped += failed;

				// Re-take the baseline from actual disk state: files already at their
				// expected state were skipped, and after a server restart there is no
				// baseline at all. A partial one would compute oldHash='' for every
				// file it misses, and a later restore would delete those files.
				await this.rescanBaseline(projectPath, sessionId);

				debug.log('snapshot', `Restore complete: ${written} written, ${outcome.filesSkipped} left as they are`);
				return { outcome, previous };
			} catch (error) {
				debug.error('snapshot', 'Error in session-scoped restore:', error);
				throw new Error(`Failed to restore: ${error}`);
			}
		});
	}

	/** Keep what a restore replaced, so the user can take the restore back. */
	rememberUndo(sessionId: string, record: RestoreUndo): void {
		this.undoRecords.set(sessionId, record);
	}

	/** The last restore of this session, while it can still be undone. */
	peekUndo(sessionId: string): RestoreUndo | null {
		return this.undoRecords.get(sessionId) ?? null;
	}

	/** Put back every file the last restore replaced. The caller moves HEAD. */
	undoRestoreFiles(projectPath: string, sessionId: string, record: RestoreUndo): Promise<number> {
		return this.enqueue(sessionId, async () => {
			this.undoRecords.delete(sessionId);
			const { written } = await this.writeFiles(projectPath, record.files);
			await this.rescanBaseline(projectPath, sessionId);
			return written;
		});
	}

	/** Bring the saved view up to the disk, writing down what changed meanwhile. */
	private async catchUpOutside(projectPath: string, sessionId: string): Promise<void> {
		// A running turn owns what changes now; its capture sorts it out.
		if (this.activeTurns.has(sessionId)) return;
		await this.rescanBaseline(projectPath, sessionId, true);
	}

	private async planFor(projectPath: string, sessionId: string, target: RestoreTarget): Promise<RestorePlan & { current: Map<string, string> }> {
		const sessionSnapshots = snapshotQueries.getBySessionId(sessionId);
		const aiTarget = this.buildExpectedState(sessionSnapshots, target.checkpointId, target.path);

		const aiContents = new Map<string, Set<string>>();
		for (const snap of sessionSnapshots) {
			for (const [filepath, change] of Object.entries(parseChanges(snap.session_changes))) {
				const contents = aiContents.get(filepath) ?? new Set<string>();
				contents.add(change.oldHash);
				contents.add(change.newHash);
				aiContents.set(filepath, contents);
			}
		}

		// Changes are judged from the earlier of the target and HEAD, so going
		// forward again (redo) still notices what was done to the AI's files.
		const reference = target.time < target.headTime ? target.time : target.headTime;
		const outsideTarget = new Map<string, string>();
		const touchedOutside = new Set<string>();
		for (const row of fileHistoryQueries.getOutsideChangesFrom(sessionId, reference)) {
			for (const [filepath, change] of Object.entries(row.changes)) {
				touchedOutside.add(filepath);
				// The first change from the target on says what the file was then.
				// A view is taken after its turn's last message, so `since` equal to
				// the target's time (same millisecond) still comes after it.
				if (row.since >= target.time && !outsideTarget.has(filepath)) outsideTarget.set(filepath, change.oldHash);
			}
		}

		const candidates = new Set([...aiTarget.keys(), ...outsideTarget.keys()]);
		const otherChat = this.otherChatPaths(sessionId, reference, candidates);
		const current = await this.currentHashes(projectPath, candidates);
		const missing = [...candidates].filter((filepath) => current.get(filepath) === '');
		const tracked = await trackedPaths(projectPath, missing);

		const plan = planRestore({ aiTarget, aiContents, outsideTarget, touchedOutside, otherChat, current, tracked });
		debug.log('snapshot', `Restore plan: ${plan.apply.size} AI change(s) to undo, ${plan.items.length} file(s) to ask about`);
		return { ...plan, current };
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

	/** Each file's content hash on disk now; '' when absent, left out when unreadable. */
	private async currentHashes(projectPath: string, paths: Set<string>): Promise<Map<string, string>> {
		const current = new Map<string, string>();
		await forEachConcurrently([...paths], SCAN_CONCURRENCY, async (filepath) => {
			try {
				// Through the blob store, so the content is kept for an undo.
				current.set(filepath, (await blobStore.hashFile(path.join(projectPath, filepath))).hash);
			} catch (error) {
				if (isMissingFile(error)) current.set(filepath, '');
				else debug.warn('snapshot', `Could not read ${filepath}; leaving it as it is:`, error);
			}
		});
		return current;
	}

	/** Write each file's content ('' = remove it, and any folder that leaves empty). */
	private async writeFiles(projectPath: string, writes: Map<string, string>): Promise<{ written: number; failed: number }> {
		let written = 0;
		let failed = 0;
		for (const [filepath, hash] of writes) {
			const fullPath = path.join(projectPath, filepath);
			try {
				if (hash) {
					const content = await blobStore.readBlob(hash);
					await fs.mkdir(path.dirname(fullPath), { recursive: true });
					await fs.writeFile(fullPath, content);
				} else {
					await fs.rm(fullPath, { force: true });
					await removeEmptyParents(projectPath, path.dirname(fullPath));
				}
				written++;
			} catch (error) {
				debug.warn('snapshot', `Could not restore ${filepath}:`, error);
				failed++;
			}
		}
		return { written, failed };
	}

	private getAllProjectSnapshots(projectId: string, worktreeId: string | null): MessageSnapshot[] {
		const db = getDatabase();
		return db.prepare(`
			SELECT s.* FROM message_snapshots s
			JOIN chat_sessions c ON c.id = s.session_id
			WHERE s.project_id = ? AND (s.is_deleted IS NULL OR s.is_deleted = 0)
				AND COALESCE(c.worktree_id, '') = ?
			ORDER BY s.created_at ASC
		`).all(projectId, worktreeId ?? '') as MessageSnapshot[];
	}


	// ========================================================================
	// Helpers
	// ========================================================================

	/**
	 * Build the expected file state map for a restore operation.
	 *
	 * Branch-aware algorithm (when targetPath is provided):
	 * 1. Separate snapshots into path (root→target) vs non-path
	 * 2. Forward walk: only apply newHash from snapshots on the path (in path order)
	 * 3. Revert walk: revert ALL non-path snapshots using oldHash (first-wins)
	 *
	 * This correctly handles multi-branch checkpoint trees by NOT including
	 * changes from other branches in the forward walk.
	 *
	 * Fallback linear algorithm (when targetPath is not provided):
	 * Walks all snapshots chronologically — only correct for single-branch paths.
	 */
	private buildExpectedState(
		sessionSnapshots: MessageSnapshot[],
		targetCheckpointMessageId: string | null,
		targetPath?: string[]
	): Map<string, string> {
		const expectedState = new Map<string, string>();
		const isInitialRestore = targetCheckpointMessageId === null;

		if (isInitialRestore) {
			// Revert ALL snapshots → everything goes back to oldHash (first-wins)
			for (const snap of sessionSnapshots) {
				if (!snap.session_changes) continue;
				try {
					const changes = JSON.parse(snap.session_changes as string) as SessionScopedChanges;
					for (const [filepath, change] of Object.entries(changes)) {
						if (!expectedState.has(filepath)) {
							expectedState.set(filepath, change.oldHash);
						}
					}
				} catch { /* skip malformed */ }
			}
		} else if (targetPath && targetPath.length > 0) {
			// Branch-aware restore: only include snapshots on the path from root to target
			const pathSet = new Set(targetPath);

			// Separate snapshots into path vs non-path
			const snapshotByMsgId = new Map<string, MessageSnapshot>();
			const nonPathSnapshots: MessageSnapshot[] = [];

			for (const snap of sessionSnapshots) {
				if (pathSet.has(snap.message_id)) {
					snapshotByMsgId.set(snap.message_id, snap);
				} else {
					nonPathSnapshots.push(snap);
				}
			}

			// Forward walk: apply path snapshots in path order (root → target)
			// Later path snapshots overwrite earlier ones for the same file (correct)
			for (const cpId of targetPath) {
				const snap = snapshotByMsgId.get(cpId);
				if (!snap?.session_changes) continue;
				try {
					const changes = JSON.parse(snap.session_changes as string) as SessionScopedChanges;
					for (const [filepath, change] of Object.entries(changes)) {
						expectedState.set(filepath, change.newHash);
					}
				} catch { /* skip malformed */ }
			}

			// Revert all non-path snapshots (changes on other branches)
			// Process in chronological order with first-wins semantics:
			// if two non-path snapshots change the same file, the earliest one's
			// oldHash is used (state before any branch diverged)
			for (const snap of nonPathSnapshots) {
				if (!snap.session_changes) continue;
				try {
					const changes = JSON.parse(snap.session_changes as string) as SessionScopedChanges;
					for (const [filepath, change] of Object.entries(changes)) {
						if (!expectedState.has(filepath)) {
							expectedState.set(filepath, change.oldHash);
						}
					}
				} catch { /* skip malformed */ }
			}
		} else {
			// Fallback: linear algorithm (no path info available)
			const targetIndex = sessionSnapshots.findIndex(
				s => s.message_id === targetCheckpointMessageId
			);

			if (targetIndex === -1) {
				debug.warn('snapshot', 'Target checkpoint snapshot not found (linear fallback)');
				return expectedState;
			}

			for (let i = 0; i <= targetIndex; i++) {
				const snap = sessionSnapshots[i];
				if (!snap.session_changes) continue;
				try {
					const changes = JSON.parse(snap.session_changes as string) as SessionScopedChanges;
					for (const [filepath, change] of Object.entries(changes)) {
						expectedState.set(filepath, change.newHash);
					}
				} catch { /* skip malformed */ }
			}

			for (let i = targetIndex + 1; i < sessionSnapshots.length; i++) {
				const snap = sessionSnapshots[i];
				if (!snap.session_changes) continue;
				try {
					const changes = JSON.parse(snap.session_changes as string) as SessionScopedChanges;
					for (const [filepath, change] of Object.entries(changes)) {
						if (!expectedState.has(filepath)) {
							expectedState.set(filepath, change.oldHash);
						}
					}
				} catch { /* skip malformed */ }
			}
		}

		return expectedState;
	}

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
			for (const hash of record.files.values()) if (hash) hashes.add(hash);
		}
		return hashes;
	}

	/**
	 * Clean up session baseline cache when session is no longer active.
	 */
	clearSessionBaseline(sessionId: string): void {
		this.sessionBaselines.delete(sessionId);
		this.activeTurns.delete(sessionId);
		this.undoRecords.delete(sessionId);
	}
}

// Export singleton instance
export const snapshotService = SnapshotService.getInstance();

/**
 * File Watcher Service
 *
 * Real-time file system watcher using Node's fs.watch (compatible with Bun)
 * Features:
 * - Per-project watcher management
 * - Debounced events to prevent spam
 * - Automatic cleanup on unwatch
 * - Cross-platform support (Windows/Unix)
 *
 * Watching strategy, per platform:
 *
 * macOS and Windows get a single `{ recursive: true }` watch on the project
 * root. Both back it with one OS-level handle (FSEvents / ReadDirectoryChangesW)
 * that covers the whole subtree, so recursion is essentially free and pruning
 * would buy nothing.
 *
 * Linux cannot do that. There, recursion is emulated with inotify and costs one
 * kernel watch per directory, with no way to exclude any of them. A project
 * containing `node_modules` blows past `fs.inotify.max_user_watches`; the
 * watcher faults with ENOSPC, gets rebuilt, and faults again — an endless
 * restart loop that pegged the CPU and, because each restart announced itself as
 * a file change, made clients reload every few seconds with nothing actually
 * changing. So on Linux we walk the tree ourselves and never watch an ignored
 * directory, which removes the overwhelming majority of the watch descriptors.
 *
 * What counts as ignored — by name, by manifest, by signature — lives in
 * `watch-ignore.ts`.
 */

/** Whether the platform's recursive `fs.watch` is a single cheap OS handle. */
const USE_NATIVE_RECURSIVE_WATCH = process.platform !== 'linux';

import { watch, type FSWatcher, existsSync } from 'node:fs';
import { stat, readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, normalize, sep } from 'node:path';
import { ws } from '$backend/utils/ws';
import { debug } from '$shared/utils/logger';
import { isScopeOfProject, scopeProjectId } from '$shared/utils/workspace-scope';
import { resolveGitDirs, type GitDirTarget } from '$backend/git/git-dirs';
import {
	beginWatchedDiscovery,
	endWatchedDiscovery,
	invalidateRepoSet,
	notifyPathChanged
} from '$backend/git/nested-repos';
import type { FileChange } from '$shared/types/filesystem';
import {
	GeneratedDirClassifier,
	isIgnoredPath,
	isMarkableDirName,
	isOutputMarker,
	isSignatureEntry
} from './watch-ignore';

/**
 * Debounce configuration
 */
const DEBOUNCE_MS = 300; // Debounce file change events

/**
 * The longest a change waits for things to go quiet. Without it, an agent or a
 * build writing a file every few hundred milliseconds is only ever reported
 * once it stops.
 */
const MAX_WAIT_MS = 1000;

/**
 * Hard ceiling on directory watches per project (Linux manual recursion only).
 * Even with ignored directories pruned, a pathological tree (generated code, a
 * huge monorepo) could still exhaust `max_user_watches`. Stop adding watches
 * past this point and tell the client its view may go stale, rather than
 * faulting into the restart loop this whole design exists to prevent.
 */
const MAX_WATCHED_DIRS = 4000;

/** Restart backoff after a watcher fault: 1s, 2s, 4s, 8s, then give up. */
const RESTART_DELAYS_MS = [1000, 2000, 4000, 8000];

/** How long a rebuilt watcher must survive before its fault count is forgiven. */
const FAULT_FORGIVENESS_MS = 60_000;

/**
 * Entries inside a git directory that never change what the Git panel renders.
 *
 * This is a denylist on purpose, and the inversion matters. Git writes almost
 * everything atomically — it creates `<name>.lock`, writes it, then renames it
 * onto `<name>` — and macOS reports that rename under the OLD name. In practice
 * `<name>.lock` is frequently the ONLY name that ever arrives: a commit reports
 * `index.lock`, `HEAD.lock` and `refs/heads/<branch>.lock` and never once
 * reports `index`, `HEAD` or the branch ref itself.
 *
 * The previous allowlist of final names (`index`, `HEAD`, `MERGE_HEAD`,
 * `REBASE_HEAD`) therefore matched almost nothing, and the sibling `refs/`
 * watcher discarded every `.lock` outright — so external commits, checkouts,
 * branch creations, stashes and tag creations produced no event at all and the
 * panel only ever refreshed when a working-tree write happened to coincide.
 *
 * Listing what to ignore fails safe in the other direction: an unrecognised
 * entry costs one debounced refresh, not a silently stale panel.
 *
 * `logs/` is deliberately NOT listed. The reflog looks like noise but is the
 * best signal we get: git appends to it whenever a ref actually moves, it is
 * written in place rather than through a lock file, and measurement showed it
 * is frequently the ONLY event the project's recursive root watch delivers for
 * `git branch` — the ref's own `.lock` never surfaces there.
 */
const GIT_INTERNAL_IGNORED = new Set([
	// Pure content churn, with no state meaning of its own; the index or ref
	// update that gives it meaning is reported separately.
	'objects',
	'lfs',
	// Never read by the panel.
	'hooks',
	'info',
	'COMMIT_EDITMSG',
	'MERGE_MSG',
	'SQUASH_MSG',
	'TAG_EDITMSG',
	'index.stat',
	'gitk.cache'
]);

const GIT_DEBOUNCE_MS = 500;

/**
 * Above this many changes in one flush, clients are told to resync instead of
 * being sent the list. Every consumer of `files:changed` also handles
 * `files:resync`, so the cut-off only changes the payload, not the outcome.
 */
const MAX_CHANGES_PER_EVENT = 1000;

/**
 * Delay before re-resolving a project's git directories after an event arrived
 * from one we do not know about yet. Debounced because the trigger is bursty:
 * `git init` and `git clone` create dozens of files under a brand-new `.git`.
 */
const GIT_TARGETS_REFRESH_MS = 1500;

/** Strip git's atomic-write suffix so `index.lock` is read as `index`. */
export function stripGitLockSuffix(entryPath: string): string {
	return entryPath.endsWith('.lock') ? entryPath.slice(0, -'.lock'.length) : entryPath;
}

/**
 * Whether a path inside a git directory represents state the Git panel shows.
 * `entryPath` is relative to the git directory itself (`index`, `HEAD`,
 * `refs/heads/main.lock`, `objects/ab/cd`, …).
 */
export function isGitStateEvent(entryPath: string): boolean {
	const normalized = stripGitLockSuffix(entryPath.replace(/\\/g, '/'));
	if (!normalized || normalized === '.') return false;
	const topLevelEntry = normalized.split('/')[0];
	if (!topLevelEntry) return false;
	return !GIT_INTERNAL_IGNORED.has(topLevelEntry);
}

/** Whether a project-relative path passes through a `.git` directory. */
export function hasGitSegment(relativePath: string): boolean {
	return relativePath.split('/').includes('.git');
}

/**
 * Watcher instance for a project
 */
interface ProjectWatcher {
	projectPath: string;
	projectId: string;
	debounceTimer: ReturnType<typeof setTimeout> | null;
	/** When the oldest change still waiting to be sent came in. */
	pendingSince: number | null;
	pendingChanges: Map<string, FileChange>;
	/** Absolute directory path -> its (non-recursive) watcher. Includes the root. */
	dirWatchers: Map<string, FSWatcher>;
	/** Set once MAX_WATCHED_DIRS was hit, so the warning is emitted only once. */
	truncated: boolean;
	/** Consecutive watcher faults; reset after a clean restart. */
	faults: number;
	/** Flipped by stopWatching so in-flight async tree walks bail out. */
	closed: boolean;
	/** Cached "is this directory generated output" decisions (see watch-ignore). */
	generated: GeneratedDirClassifier;
	/**
	 * Every known git directory -> the working tree it belongs to. Covers the
	 * project's own repo and each sub-repo, and is the attribution table for
	 * git events seen by the project's recursive root watch.
	 */
	gitDirOwners: Map<string, string>;
	/** Git directory -> the handles held on it (its root and its `refs/`). */
	gitWatchers: Map<string, FSWatcher[]>;
	/**
	 * Git directories that were re-resolved and still turned out not to belong to
	 * this project, so their churn never schedules another resolve.
	 */
	rejectedGitDirs: Set<string>;
	/** Git dirs awaiting the next resolve, to be judged once it completes. */
	unresolvedGitDirs: Set<string>;
	/** Working trees with git state changes awaiting the debounced emit. */
	pendingGitRepos: Set<string>;
	gitDebounceTimer: ReturnType<typeof setTimeout> | null;
	gitTargetsTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * File Watcher Manager
 * Manages file watchers per project
 */
class FileWatcherManager {
	private watchers = new Map<string, ProjectWatcher>();

	/**
	 * Per-project set of connection ids currently viewing the project.
	 * The watcher is a shared singleton per project; it must stay alive while
	 * ANY connection is viewing (multi-tab / multi-device) and be torn down
	 * only when the last viewer leaves. Reference-counting here avoids the
	 * previous bug where one viewer's unwatch killed the watcher for everyone,
	 * and where switching projects leaked orphaned watchers.
	 */
	private viewers = new Map<string, Set<string>>();

	/** Projects with an in-flight auto-restart, to avoid overlapping restarts. */
	private restarting = new Set<string>();

	/**
	 * Per-project dirty file tracking for snapshot system.
	 * Accumulates changed file relative paths between snapshot captures, with
	 * the time of each path's latest event.
	 */
	private dirtyFiles = new Map<string, Map<string, number>>();

	/**
	 * Get dirty files accumulated since last clear for a project.
	 */
	getDirtyFiles(projectId: string): Set<string> {
		return new Set(this.dirtyFiles.get(projectId)?.keys() ?? []);
	}

	/**
	 * When the watcher last saw a path change (epoch ms), or undefined when it
	 * saw nothing — the only record of WHEN a file was deleted, since a deleted
	 * file has no mtime left to read.
	 */
	getLastChangeAt(projectId: string, relativePath: string): number | undefined {
		return this.dirtyFiles.get(projectId)?.get(relativePath);
	}

	/**
	 * Clear dirty files after snapshot capture.
	 */
	clearDirtyFiles(projectId: string): void {
		this.dirtyFiles.delete(projectId);
	}

	/**
	 * Track a file as dirty for snapshot purposes.
	 */
	private trackDirtyFile(projectId: string, relativePath: string): void {
		if (!this.dirtyFiles.has(projectId)) {
			this.dirtyFiles.set(projectId, new Map());
		}
		this.dirtyFiles.get(projectId)!.set(relativePath, Date.now());
	}

	/**
	 * Register a connection as a viewer of a project and ensure a watcher is
	 * running. Returns true if the project is being watched after the call.
	 */
	async addViewer(connId: string, projectId: string, projectPath: string): Promise<boolean> {
		if (!this.viewers.has(projectId)) {
			this.viewers.set(projectId, new Set());
		}
		this.viewers.get(projectId)!.add(connId);

		if (this.watchers.has(projectId)) return true;
		return this.startWatching(projectId, projectPath);
	}

	/**
	 * Remove a connection as a viewer of a project. Stops the watcher only when
	 * no viewers remain.
	 */
	removeViewer(connId: string, projectId: string): void {
		const set = this.viewers.get(projectId);
		if (!set) return;
		set.delete(connId);
		if (set.size === 0) {
			this.viewers.delete(projectId);
			this.stopWatching(projectId);
		}
	}

	/**
	 * Remove a connection from every project it was viewing. Called on hard
	 * disconnect (tab close, network drop) where no explicit unwatch arrives.
	 */
	removeViewerFromAll(connId: string): void {
		for (const projectId of Array.from(this.viewers.keys())) {
			this.removeViewer(connId, projectId);
		}
	}

	/** In-flight start promises, to coalesce concurrent start requests. */
	private starting = new Map<string, Promise<boolean>>();

	/**
	 * Start watching a project directory. Concurrent calls for the same project
	 * are coalesced: `fs.watch` setup awaits a `stat`, so without this guard two
	 * near-simultaneous viewers (e.g. two devices) could each build a watcher and
	 * leak one.
	 */
	async startWatching(projectId: string, projectPath: string, faults = 0): Promise<boolean> {
		// Already watching this project
		if (this.watchers.has(projectId)) {
			debug.log('file', `Already watching project: ${projectId}`);
			return true;
		}

		const inflight = this.starting.get(projectId);
		if (inflight) return inflight;

		const startPromise = this.doStartWatching(projectId, projectPath, faults);
		this.starting.set(projectId, startPromise);
		try {
			return await startPromise;
		} finally {
			this.starting.delete(projectId);
		}
	}

	private async doStartWatching(
		projectId: string,
		projectPath: string,
		faults = 0
	): Promise<boolean> {
		try {
			// Normalize path
			const normalizedPath = normalize(projectPath);

			// Verify path exists and is a directory
			const pathStat = await stat(normalizedPath);
			if (!pathStat.isDirectory()) {
				debug.error('file', `Path is not a directory: ${normalizedPath}`);
				return false;
			}

			const projectWatcher: ProjectWatcher = {
				projectPath: normalizedPath,
				projectId,
				debounceTimer: null,
				pendingSince: null,
				pendingChanges: new Map(),
				dirWatchers: new Map(),
				truncated: false,
				faults,
				closed: false,
				generated: new GeneratedDirClassifier(normalizedPath),
				gitDirOwners: new Map(),
				gitWatchers: new Map(),
				rejectedGitDirs: new Set(),
				unresolvedGitDirs: new Set(),
				pendingGitRepos: new Set(),
				gitDebounceTimer: null,
				gitTargetsTimer: null
			};
			this.watchers.set(projectId, projectWatcher);

			// From here on this watcher is the authority on when the project's
			// sub-repo set and their working states change, so discovery can stop
			// re-deriving them on a short clock. Paired with `endWatchedDiscovery`
			// in `stopWatching`, which puts discovery back on the clock.
			beginWatchedDiscovery(normalizedPath);

			// Watch the root synchronously so events are never missed while the
			// (async) subtree walk is still in progress.
			if (!this.watchDir(projectWatcher, normalizedPath)) {
				this.watchers.delete(projectId);
				return false;
			}

			// Resolve and watch the project's git directories (for external git
			// operations). Async, but nothing is missed while it runs: git dirs
			// inside the project tree are already covered by the root watch above.
			void this.syncGitWatchers(projectId);

			// On Linux the root watch only covers the root itself. Walk the tree in
			// the background so every non-ignored directory gets its own watch;
			// elsewhere the root's recursive handle already covers everything.
			if (!USE_NATIVE_RECURSIVE_WATCH) {
				void this.watchSubtree(projectWatcher, normalizedPath);
			}

			// Forgive earlier faults once a rebuild has held steady, so an isolated
			// hiccup much later still gets the full retry budget instead of
			// inheriting an exhausted one.
			if (faults > 0) {
				setTimeout(() => {
					if (this.watchers.get(projectId) === projectWatcher) projectWatcher.faults = 0;
				}, FAULT_FORGIVENESS_MS);
			}

			debug.log('file', `Started watching project: ${projectId} at ${normalizedPath}`);
			return true;
		} catch (error) {
			debug.error('file', `Failed to start watching project ${projectId}:`, error);
			return false;
		}
	}

	/**
	 * Attach a non-recursive watcher to a single directory.
	 * Returns false when the directory could not be watched (gone, permission
	 * denied, or the per-project ceiling was reached).
	 */
	private watchDir(pw: ProjectWatcher, dir: string): boolean {
		if (pw.closed || pw.dirWatchers.has(dir)) return true;

		if (pw.dirWatchers.size >= MAX_WATCHED_DIRS) {
			if (!pw.truncated) {
				pw.truncated = true;
				debug.warn(
					'file',
					`Watch ceiling (${MAX_WATCHED_DIRS} dirs) reached for project ${pw.projectId}; deeper directories will not report changes`
				);
				ws.emit.project(scopeProjectId(pw.projectId), 'files:watch-error', {
					projectId: pw.projectId,
					error: `Project is too large to watch entirely (${MAX_WATCHED_DIRS}+ directories). Changes in deeply nested folders may not appear automatically.`
				});
			}
			return false;
		}

		try {
			// The root watch is recursive where that's a single OS handle; every
			// other watch (and every Linux watch) covers exactly one directory.
			// Either way `filename` arrives relative to `dir`, so the change handler
			// resolves it the same way.
			const recursive = USE_NATIVE_RECURSIVE_WATCH && dir === pw.projectPath;
			const watcher = watch(dir, { recursive }, (eventType, filename) => {
				if (filename) this.handleFileChange(pw.projectId, dir, filename, eventType);
			});

			// fs.watch can fault (and on some platforms go silently deaf) under heavy
			// churn or after sleep/wake. A fault on a nested directory only costs us
			// that subtree, so drop it quietly; a fault on the root means the project
			// is unwatched and warrants a full rebuild.
			watcher.on('error', (error) => {
				if (dir === pw.projectPath) {
					debug.error('file', `Watcher error for project ${pw.projectId}:`, error);
					ws.emit.project(pw.projectId, 'files:watch-error', {
						projectId: pw.projectId,
						error: error.message || 'File watcher error'
					});
					this.scheduleRestart(pw.projectId);
				} else {
					debug.warn('file', `Dropping faulted watcher for ${dir}:`, error);
					this.unwatchDir(pw, dir);
				}
			});

			pw.dirWatchers.set(dir, watcher);
			return true;
		} catch (error) {
			// ENOENT/EACCES on a nested directory is normal (it may have vanished
			// between readdir and watch); only the root failing is fatal.
			if (dir === pw.projectPath) {
				debug.error('file', `Failed to watch project root ${dir}:`, error);
				return false;
			}
			debug.log('file', `Skipped unwatchable directory ${dir}`);
			return false;
		}
	}

	/**
	 * Close the watcher for `dir` and every directory beneath it.
	 * Called when a directory is deleted or renamed away.
	 */
	private unwatchDir(pw: ProjectWatcher, dir: string): void {
		const prefix = dir.endsWith(sep) ? dir : dir + sep;
		for (const [watched, watcher] of pw.dirWatchers) {
			if (watched !== dir && !watched.startsWith(prefix)) continue;
			try {
				watcher.close();
			} catch {
				// Already closed — nothing to do.
			}
			pw.dirWatchers.delete(watched);
		}
	}

	/**
	 * Recursively attach watchers to every non-ignored directory under `dir`.
	 * Ignored directories (node_modules, .git, build output, …) are never
	 * descended into — that pruning is what keeps the watch count survivable.
	 *
	 * `announceGitDirs` reports each pruned `.git` to git discovery. Set it when
	 * walking a directory that just APPEARED: everything inside it was created
	 * before this watcher had a handle on it, so a `git clone` or `git init` into
	 * a fresh nested path emits no event we can ever see. Pruning `.git` without
	 * announcing it therefore lost the sub-repo for the whole session. The
	 * initial walk leaves it off — `syncGitWatchers` already resolves the tree.
	 */
	private async watchSubtree(pw: ProjectWatcher, dir: string, announceGitDirs = false): Promise<void> {
		if (pw.closed) return;

		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return; // Directory vanished or is unreadable — nothing to watch.
		}
		const names = entries.map((entry) => entry.name);

		for (const entry of entries) {
			if (pw.closed) return;
			if (!entry.isDirectory()) continue;

			const childPath = join(dir, entry.name);
			const relativePath = relative(pw.projectPath, childPath).replace(/\\/g, '/');
			if (isIgnoredPath(relativePath)) {
				if (announceGitDirs && entry.name === '.git') {
					this.routeGitEvent(pw, relativePath, childPath);
				}
				continue;
			}
			// Output that is only recognisable by its manifest or its own contents
			// (`target/` beside `Cargo.toml`, a virtualenv under any name).
			if (await pw.generated.isGenerated(childPath, names)) continue;
			if (pw.closed) return;

			if (!this.watchDir(pw, childPath)) {
				// Ceiling reached — stop descending entirely rather than watching an
				// arbitrary subset that depends on directory ordering.
				if (pw.truncated) return;
				continue;
			}
			await this.watchSubtree(pw, childPath, announceGitDirs);
		}
	}

	/**
	 * Stop watching a project directory
	 */
	stopWatching(projectId: string): boolean {
		const projectWatcher = this.watchers.get(projectId);
		if (!projectWatcher) {
			debug.log('file', `Not watching project: ${projectId}`);
			return false;
		}

		try {
			// Stop any in-flight subtree walk from re-adding watchers behind us.
			projectWatcher.closed = true;

			// Close every directory watcher (the root included)
			for (const dirWatcher of projectWatcher.dirWatchers.values()) {
				try {
					dirWatcher.close();
				} catch {
					// Already closed — nothing to do.
				}
			}
			projectWatcher.dirWatchers.clear();

			// Close git watchers
			for (const gitDirPath of Array.from(projectWatcher.gitWatchers.keys())) {
				this.closeGitDirWatchers(projectWatcher, gitDirPath);
			}
			projectWatcher.gitDirOwners.clear();

			// No more signals from here, so discovery must not keep trusting them.
			endWatchedDiscovery(projectWatcher.projectPath);

			// Clear debounce timers
			if (projectWatcher.debounceTimer) {
				clearTimeout(projectWatcher.debounceTimer);
			}
			if (projectWatcher.gitDebounceTimer) {
				clearTimeout(projectWatcher.gitDebounceTimer);
			}
			if (projectWatcher.gitTargetsTimer) {
				clearTimeout(projectWatcher.gitTargetsTimer);
			}

			// Remove from map
			this.watchers.delete(projectId);

			debug.log('file', `Stopped watching project: ${projectId}`);
			return true;
		} catch (error) {
			debug.error('file', `Error stopping watcher for project ${projectId}:`, error);
			return false;
		}
	}

	/**
	 * Fully release a project: drop all viewers and any pending restart, then
	 * stop the watcher. Used when a project is removed entirely (not just when a
	 * single viewer navigates away).
	 */
	releaseProject(projectId: string): void {
		this.viewers.delete(projectId);
		this.restarting.delete(projectId);
		this.stopWatching(projectId);
	}

	/**
	 * Release every workspace of a project — the main tree and each worktree.
	 * Watchers are keyed per workspace, so releasing the project id alone would
	 * leave a deleted project's worktree watchers running.
	 */
	releaseProjectScopes(projectId: string): void {
		for (const key of [...this.watchers.keys(), ...this.viewers.keys()]) {
			if (isScopeOfProject(key, projectId)) this.releaseProject(key);
		}
	}

	/**
	 * Check if a project is being watched
	 */
	isWatching(projectId: string): boolean {
		return this.watchers.has(projectId);
	}

	/**
	 * Get all watched project IDs
	 */
	getWatchedProjects(): string[] {
		return Array.from(this.watchers.keys());
	}

	/**
	 * Handle a change reported by the watcher on `dir`.
	 * `filename` is relative to `dir`, not to the project root.
	 */
	private async handleFileChange(
		projectId: string,
		dir: string,
		filename: string,
		eventType: string
	): Promise<void> {
		const projectWatcher = this.watchers.get(projectId);
		if (!projectWatcher || projectWatcher.closed) return;

		// Build full path, then derive the project-relative path — the ignore rules
		// are defined against the project root, and `filename` is only relative to
		// the directory that reported it.
		const fullPath = join(dir, filename);
		const relativePath = relative(projectWatcher.projectPath, fullPath).replace(/\\/g, '/');

		// Paths outside the project (possible on some platforms for rename events)
		// never reach clients.
		if (relativePath.startsWith('..')) return;

		// Git metadata is not a working-tree change — it drives the Git panel
		// instead. This runs BEFORE `isIgnoredPath`, which discards every `.git`
		// path: where the root watch is recursive it is the only thing that sees
		// a sub-repo's git dir, so dropping it here is what left a commit made
		// inside a nested repo completely unreported.
		// Tell sub-repo discovery before anything below filters the path away.
		// It decides for itself what a path means: `routeGitEvent` swallows every
		// `.git` path, so `.git/info/exclude` — which moves the reported repo set
		// just like `.gitignore` — would otherwise never reach it.
		notifyPathChanged(projectWatcher.projectPath, fullPath);

		if (this.routeGitEvent(projectWatcher, relativePath, fullPath)) return;

		if (isIgnoredPath(relativePath)) return;

		// A signature or manifest appearing or vanishing changes what counts as
		// generated, so re-decide before judging this very event by it.
		const entryName = basename(fullPath);
		if (isSignatureEntry(entryName) || isOutputMarker(entryName)) {
			this.reclassify(projectWatcher, entryName, dirname(fullPath));
		}

		if (await projectWatcher.generated.isInsideGenerated(relativePath)) return;
		if (projectWatcher.closed) return;

		// Determine change type
		let changeType: 'created' | 'modified' | 'deleted';
		let isDirectory = false;
		if (eventType === 'change') {
			changeType = 'modified';
		} else {
			// 'rename' event — check if file exists to distinguish create from delete
			try {
				const entryStat = await stat(fullPath);
				isDirectory = entryStat.isDirectory();
				changeType = 'created';
			} catch {
				changeType = 'deleted';
			}
		}

		// Where recursion is emulated, keep the watch set in step with the tree: a
		// new directory needs its own watcher, and a removed one must release its
		// descendants' watchers so they can't leak.
		if (!USE_NATIVE_RECURSIVE_WATCH) {
			if (isDirectory && changeType === 'created') {
				if (!(await projectWatcher.generated.isGenerated(fullPath)) && this.watchDir(projectWatcher, fullPath)) {
					// Announce pruned git dirs: this subtree existed before we could
					// watch it, so anything already inside it emitted no event.
					void this.watchSubtree(projectWatcher, fullPath, true);
				}
			} else if (changeType === 'deleted' && projectWatcher.dirWatchers.has(fullPath)) {
				this.unwatchDir(projectWatcher, fullPath);
			}
		}
		if (changeType === 'deleted') projectWatcher.generated.forgetTree(fullPath);

		// Track dirty file for snapshot system
		this.trackDirtyFile(projectId, relativePath);

		// Create file change object
		const fileChange: FileChange = {
			path: fullPath,
			type: changeType,
			timestamp: new Date().toISOString()
		};

		// Add to pending changes (using path as key to dedupe)
		projectWatcher.pendingChanges.set(fullPath, fileChange);

		// Debounce, but never past MAX_WAIT_MS from the first change waiting.
		if (projectWatcher.debounceTimer) {
			clearTimeout(projectWatcher.debounceTimer);
		}
		const now = Date.now();
		projectWatcher.pendingSince ??= now;
		const wait = Math.max(0, Math.min(DEBOUNCE_MS, projectWatcher.pendingSince + MAX_WAIT_MS - now));

		projectWatcher.debounceTimer = setTimeout(() => {
			this.flushPendingChanges(projectId);
		}, wait);
	}

	/**
	 * Re-decide the directories a signature or manifest describes: its parent
	 * for a signature (`CACHEDIR.TAG`, `pyvenv.cfg`), the output-named siblings
	 * for a manifest (`Cargo.toml` → `target/`). The cached decisions are dropped
	 * synchronously so the triggering event is already judged by the new state.
	 *
	 * Where recursion is emulated the watch set follows: a directory that just
	 * became generated releases its handles, and one that stopped being generated
	 * (its manifest was deleted) is walked and watched like a new directory.
	 */
	private reclassify(pw: ProjectWatcher, entryName: string, parentDir: string): void {
		const signature = isSignatureEntry(entryName);
		if (signature) pw.generated.forget(parentDir);
		const manifest = isOutputMarker(entryName);
		if (manifest) pw.generated.forgetMarkableChildren(parentDir);
		if (USE_NATIVE_RECURSIVE_WATCH) return;

		void (async () => {
			const dirs: string[] = signature ? [parentDir] : [];
			if (manifest) {
				try {
					const entries = await readdir(parentDir, { withFileTypes: true });
					for (const entry of entries) {
						if (entry.isDirectory() && isMarkableDirName(entry.name)) dirs.push(join(parentDir, entry.name));
					}
				} catch {
					// The directory went away; its own deletion event cleans up.
				}
			}
			for (const dir of dirs) await this.syncWatchState(pw, dir);
		})();
	}

	/** Linux only: make `dir`'s watch match its current generated decision. */
	private async syncWatchState(pw: ProjectWatcher, dir: string): Promise<void> {
		if (dir === pw.projectPath) return;
		const generated = await pw.generated.isGenerated(dir);
		if (pw.closed) return;
		if (generated) {
			if (pw.dirWatchers.has(dir)) this.unwatchDir(pw, dir);
			return;
		}
		const relativePath = relative(pw.projectPath, dir).replace(/\\/g, '/');
		if (pw.dirWatchers.has(dir) || !pw.dirWatchers.has(dirname(dir)) || isIgnoredPath(relativePath)) return;
		if (this.watchDir(pw, dir)) void this.watchSubtree(pw, dir, true);
	}

	/**
	 * Flush pending changes to clients
	 */
	private flushPendingChanges(projectId: string): void {
		const projectWatcher = this.watchers.get(projectId);
		if (!projectWatcher || projectWatcher.pendingChanges.size === 0) return;

		// Convert pending changes to array
		const changes = Array.from(projectWatcher.pendingChanges.values());

		// Clear pending changes
		projectWatcher.pendingChanges.clear();
		projectWatcher.pendingSince = null;
		projectWatcher.debounceTimer = null;

		// A burst this large (an install, a build writing its output, a checkout)
		// is one resync, not a list of every path. Every client re-reads its view
		// once either way; the list only added megabytes to each of them.
		if (changes.length > MAX_CHANGES_PER_EVENT) {
			ws.emit.project(scopeProjectId(projectId), 'files:resync', {
				projectId,
				timestamp: Date.now()
			});
			debug.log('file', `Collapsed ${changes.length} file changes into a resync for project ${projectId}`);
			return;
		}

		// Emit changes to users currently viewing the project
		ws.emit.project(scopeProjectId(projectId), 'files:changed', {
			projectId,
			changes,
			timestamp: Date.now()
		});

		debug.log(
			'file',
			`Emitted ${changes.length} file changes for project ${projectId}`
		);
	}

	/**
	 * Resolve every git directory this project depends on and reconcile the
	 * watchers held for them.
	 *
	 * Every git dir gets its own handles, including the ones already inside the
	 * watched tree. That is deliberate redundancy, not an oversight: measurement
	 * showed the two paths see different events for the same operation — the
	 * project's recursive root watch reports `git branch` only as a reflog write,
	 * while a watch rooted at `refs/` reports the ref's own lock file. Neither is
	 * complete alone, both are debounced into one emit, and the cost is two
	 * handles per repo against a sub-repo count already capped at 50.
	 *
	 * Git dirs OUTSIDE the tree — a project opened at a repo subfolder, a linked
	 * worktree, a submodule whose git dir lives in the superproject — have no
	 * other source at all, which is why resolving them is what makes those
	 * layouts work rather than silently reporting nothing.
	 */
	private async syncGitWatchers(projectId: string): Promise<void> {
		const projectWatcher = this.watchers.get(projectId);
		if (!projectWatcher || projectWatcher.closed) return;

		let targets: GitDirTarget[];
		try {
			targets = await resolveGitDirs(projectWatcher.projectPath);
		} catch (error) {
			debug.warn('file', `Failed to resolve git dirs for project ${projectId}:`, error);
			return;
		}

		// The project may have been swapped or torn down while `git rev-parse` ran.
		if (projectWatcher.closed || this.watchers.get(projectId) !== projectWatcher) return;

		// A git dir can appear twice (a worktree's own dir and its common dir);
		// the first owner wins, which keeps shared refs attributed to the repo
		// that actually owns them.
		const ownerByGitDir = new Map<string, string>();
		for (const target of targets) {
			if (!ownerByGitDir.has(target.gitDir)) ownerByGitDir.set(target.gitDir, target.repoPath);
			if (!ownerByGitDir.has(target.commonDir)) ownerByGitDir.set(target.commonDir, target.repoPath);
		}
		projectWatcher.gitDirOwners = ownerByGitDir;

		// Release handles on git dirs that are gone (repo deleted, worktree pruned).
		for (const gitDirPath of Array.from(projectWatcher.gitWatchers.keys())) {
			if (ownerByGitDir.has(gitDirPath)) continue;
			this.closeGitDirWatchers(projectWatcher, gitDirPath);
		}

		for (const [gitDirPath, repoPath] of ownerByGitDir) {
			this.watchGitDir(projectWatcher, gitDirPath, repoPath);
		}

		// Anything that triggered this resolve and is still unaccounted for does
		// not belong to the project (a package-manager checkout the sub-repo
		// policy rejects); remember it so its churn cannot re-trigger forever.
		for (const gitDirPath of projectWatcher.unresolvedGitDirs) {
			if (!ownerByGitDir.has(gitDirPath)) projectWatcher.rejectedGitDirs.add(gitDirPath);
		}
		projectWatcher.unresolvedGitDirs.clear();

		debug.log(
			'file',
			`Watching ${projectWatcher.gitWatchers.size} git dir(s) for project ${projectId}`
		);
	}

	/**
	 * Attach handles to one git directory: its root (where `index`, `HEAD` and
	 * the in-progress operation markers live) and `refs/` recursively.
	 */
	private watchGitDir(projectWatcher: ProjectWatcher, gitDirPath: string, repoPath: string): void {
		if (projectWatcher.closed || projectWatcher.gitWatchers.has(gitDirPath)) return;
		if (!existsSync(gitDirPath)) return;

		const attached: FSWatcher[] = [];
		const attach = (dirToWatch: string, recursive: boolean): void => {
			if (!existsSync(dirToWatch)) return;
			try {
				const watcher = watch(dirToWatch, { recursive }, (_eventType, filename) => {
					if (!filename) return;
					const fullPath = join(dirToWatch, String(filename));

					// These handles are their own event source: nothing here reaches
					// `handleFileChange`, and on Linux — where `.git` is pruned from the
					// recursive walk — they are the ONLY source for it. Discovery has to
					// be told from here too, before `isGitStateEvent` filters, since that
					// filter answers 'does the panel show this' and drops `info/exclude`,
					// which discovery very much cares about.
					notifyPathChanged(projectWatcher.projectPath, fullPath);

					const entryPath = relative(gitDirPath, fullPath);
					if (!isGitStateEvent(entryPath)) return;
					this.emitGitChanged(projectWatcher.projectId, repoPath);
				});
				// A faulted git watcher used to be swallowed in silence, leaving the
				// panel with no event source and no way to notice. Re-resolving
				// rebuilds the handles from scratch.
				watcher.on('error', (error) => {
					debug.warn('file', `Git watcher error for ${dirToWatch}:`, error);
					this.closeGitDirWatchers(projectWatcher, gitDirPath);
					this.scheduleGitTargetsRefresh(projectWatcher.projectId);
				});
				attached.push(watcher);
			} catch (error) {
				debug.warn('file', `Failed to watch git dir ${dirToWatch}:`, error);
			}
		};

		attach(gitDirPath, false);
		attach(join(gitDirPath, 'refs'), true);

		if (attached.length > 0) projectWatcher.gitWatchers.set(gitDirPath, attached);
	}

	/** Close and forget every handle held on one git directory. */
	private closeGitDirWatchers(projectWatcher: ProjectWatcher, gitDirPath: string): void {
		const attached = projectWatcher.gitWatchers.get(gitDirPath);
		if (!attached) return;
		for (const watcher of attached) {
			try {
				watcher.close();
			} catch {
				// Already closed — nothing to do.
			}
		}
		projectWatcher.gitWatchers.delete(gitDirPath);
	}

	/**
	 * Queue a re-resolve of the project's git directories, for when an event
	 * arrives from a `.git` we do not know about — `git init` or `git clone` run
	 * inside the project while it is open.
	 *
	 * This is the one signal that the project's repo SET changed, so it drops
	 * the cached sub-repo walk first. Without that, `resolveGitDirs` answers
	 * from a walk taken before the new repo existed, the git dir stays
	 * unaccounted for, and `syncGitWatchers` files it under `rejectedGitDirs` —
	 * which is permanent, and which `routeGitEvent` then uses to stop
	 * scheduling refreshes for it. A repo created in an open project would
	 * never be watched again.
	 */
	private scheduleGitTargetsRefresh(projectId: string, gitDirPath?: string): void {
		const projectWatcher = this.watchers.get(projectId);
		if (!projectWatcher || projectWatcher.closed) return;

		if (gitDirPath) projectWatcher.unresolvedGitDirs.add(gitDirPath);
		if (projectWatcher.gitTargetsTimer) return;

		projectWatcher.gitTargetsTimer = setTimeout(() => {
			projectWatcher.gitTargetsTimer = null;
			if (projectWatcher.closed) return;
			invalidateRepoSet(projectWatcher.projectPath);
			void this.syncGitWatchers(projectId).then(() => {
				if (projectWatcher.closed) return;
				// The repo set itself changed, so tell clients: this is what flips a
				// panel out of "Not a git repository" after an external `git init`.
				this.emitGitChanged(projectId, projectWatcher.projectPath);
			});
		}, GIT_TARGETS_REFRESH_MS);
	}

	/**
	 * Handle a change under a `.git` directory reported by the project's own
	 * (recursive) root watch. Returns true when the event was git metadata and
	 * must not be forwarded as a working-tree change.
	 */
	private routeGitEvent(projectWatcher: ProjectWatcher, relativePath: string, fullPath: string): boolean {
		if (!hasGitSegment(relativePath)) return false;

		const segments = relativePath.split('/');
		const gitSegmentIndex = segments.indexOf('.git');
		const gitDirPath = join(projectWatcher.projectPath, ...segments.slice(0, gitSegmentIndex + 1));

		const repoPath = projectWatcher.gitDirOwners.get(gitDirPath);
		if (repoPath) {
			if (isGitStateEvent(relative(gitDirPath, fullPath))) {
				this.emitGitChanged(projectWatcher.projectId, repoPath);
			}
		} else if (!projectWatcher.rejectedGitDirs.has(gitDirPath)) {
			this.scheduleGitTargetsRefresh(projectWatcher.projectId, gitDirPath);
		}

		return true;
	}

	/**
	 * Debounced emit of git:changed, carrying every working tree that moved since
	 * the last flush so clients can refresh sub-repos selectively.
	 */
	private emitGitChanged(projectId: string, repoPath: string): void {
		const projectWatcher = this.watchers.get(projectId);
		if (!projectWatcher || projectWatcher.closed) return;

		projectWatcher.pendingGitRepos.add(repoPath);

		if (projectWatcher.gitDebounceTimer) {
			clearTimeout(projectWatcher.gitDebounceTimer);
		}

		projectWatcher.gitDebounceTimer = setTimeout(() => {
			projectWatcher.gitDebounceTimer = null;
			const repoPaths = Array.from(projectWatcher.pendingGitRepos);
			projectWatcher.pendingGitRepos.clear();
			ws.emit.project(scopeProjectId(projectId), 'git:changed', {
				projectId,
				repoPaths,
				timestamp: Date.now()
			});
			debug.log(
				'file',
				`Emitted git:changed for project ${projectId} (${repoPaths.length} repo(s))`
			);
		}, GIT_DEBOUNCE_MS);
	}

	/**
	 * Schedule a rebuild of a project's watcher after a fault, backing off on
	 * each consecutive failure and giving up once the backoff is exhausted.
	 *
	 * The backoff matters: a fault whose cause is structural (the platform watch
	 * limit, a permission change) reproduces immediately on restart. A fixed 1s
	 * retry turned that into an endless rebuild loop that pegged the CPU and,
	 * because each restart announced itself as a file change, made every client
	 * reload its editor every second.
	 */
	private scheduleRestart(projectId: string): void {
		if (this.restarting.has(projectId)) return;
		// Only restart if someone is still viewing the project.
		if (!this.viewers.get(projectId)?.size) return;

		const current = this.watchers.get(projectId);
		if (!current) return;

		const attempt = current.faults;
		const delay = RESTART_DELAYS_MS[attempt];
		if (delay === undefined) {
			debug.error(
				'file',
				`Watcher for project ${projectId} faulted ${attempt} times; giving up on automatic restart`
			);
			ws.emit.project(scopeProjectId(projectId), 'files:watch-error', {
				projectId,
				error: 'File watching stopped after repeated failures. Refresh to retry.'
			});
			// No more signals are coming, so sub-repo discovery must stop trusting
			// this watcher and go back to re-deriving on its own clock. Without
			// this the claim outlives the watcher that made it.
			this.stopWatching(projectId);
			return;
		}

		this.restarting.add(projectId);

		setTimeout(async () => {
			this.restarting.delete(projectId);
			if (!this.viewers.get(projectId)?.size) return;

			const projectPath = this.watchers.get(projectId)?.projectPath;
			if (!projectPath) return;

			debug.warn(
				'file',
				`Restarting faulted watcher for project ${projectId} (attempt ${attempt + 1})`
			);
			this.stopWatching(projectId);
			const ok = await this.startWatching(projectId, projectPath, attempt + 1);
			if (!ok) return;

			// A faulted watcher may have dropped events while down. Ask clients to
			// reconcile — deliberately NOT via `files:changed`, which means "these
			// specific paths changed" and made consumers tear down and rebuild live
			// views (the open diff editor) on every restart.
			ws.emit.project(scopeProjectId(projectId), 'files:resync', {
				projectId,
				timestamp: Date.now()
			});
		}, delay);
	}

	/**
	 * Stop all watchers (cleanup)
	 */
	stopAll(): void {
		for (const projectId of this.watchers.keys()) {
			this.stopWatching(projectId);
		}
		debug.log('file', 'Stopped all file watchers');
	}
}

// Export singleton instance
export const fileWatcher = new FileWatcherManager();

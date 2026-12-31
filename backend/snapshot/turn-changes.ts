/**
 * Per-turn file changes, read from checkpoint snapshots.
 *
 * This is the source of truth for "what did this turn change", and it is
 * deliberately NOT derived from tool calls. A snapshot is a gitignore-aware
 * disk diff, so it sees a file rewritten by `sed`, a formatter, a codemod, an
 * `apply_patch`, a notebook edit or a sub-agent — none of which necessarily
 * surface as an Edit/Write tool_use, and several of which reach the frontend
 * with their inputs stripped (see subagent-wire-trim.ts). Reading the disk
 * instead of the transcript means a tool that does not exist yet is already
 * handled.
 *
 * The trade-off is honest and must stay visible in the UI: a turn's delta is
 * everything that changed on disk while the turn ran, which can include the
 * user's own save or a build artifact that no .gitignore covers. It is "changed
 * during this turn", not "provably written by the model".
 */

import type { SessionScopedChanges } from '$shared/types/database/schema';
import { naturalCompare } from '$shared/utils/compare';
import { countLineChangesAsync, isBinaryBuffer } from '$shared/utils/diff-calculator';
import { detectRenames, type FingerprintSource, type PathChange } from './rename-detection';

export { isBinaryBuffer };

/** Past this a file is kept but not compared: counting or showing its lines helps nobody. */
export const MAX_COMPARED_BYTES = 5 * 1024 * 1024;

/** Whether content is not to be compared line by line: binary, or too long to. */
export function isOpaque(buffer: Buffer): boolean {
	return buffer.length > MAX_COMPARED_BYTES || isBinaryBuffer(buffer);
}

export type TurnFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface TurnFileChange {
	/**
	 * Project-relative path with forward slashes, as stored in the snapshot.
	 * For a rename, where the file is now.
	 */
	path: string;
	/** For a rename only: where the file was before the turn. */
	oldPath?: string;
	status: TurnFileStatus;
	insertions: number;
	deletions: number;
	isBinary: boolean;
	/**
	 * False when a blob this file needs is no longer readable. The change still
	 * happened — only its content is gone — so the row is kept and the UI says
	 * so, rather than rendering a diff of nothing.
	 */
	contentAvailable: boolean;
}

/** Which way a file moved, decided by which side of the change has content. */
export function statusOf(oldHash: string, newHash: string): TurnFileStatus {
	if (!oldHash) return 'added';
	if (!newHash) return 'deleted';
	return 'modified';
}

/** What one (old, new) pair of blobs amounts to as a +/- badge. */
export interface PairLineStats {
	insertions: number;
	deletions: number;
	isBinary: boolean;
	/** False when a blob this pair needs is no longer readable. */
	contentAvailable: boolean;
}

/**
 * Where a pair's numbers come from. Production passes `blobLineStats`
 * (backend/snapshot/line-stats.ts), which counts each pair once and remembers
 * it; tests pass `statsFromBlobs` over an in-memory store.
 */
export type LineStatsSource = (oldHash: string, newHash: string) => Promise<PairLineStats>;

/**
 * Count one pair straight from its blobs. This is the single definition of
 * "how many lines did this change" — the cache only stores what it returns.
 */
export async function countPairFromBlobs(
	oldHash: string,
	newHash: string,
	readBlob: (hash: string) => Promise<Buffer>
): Promise<PairLineStats> {
	let oldBuf: Buffer | null = null;
	let newBuf: Buffer | null = null;
	let contentAvailable = true;

	if (oldHash) {
		try {
			oldBuf = await readBlob(oldHash);
		} catch {
			contentAvailable = false;
		}
	}
	if (newHash) {
		try {
			newBuf = await readBlob(newHash);
		} catch {
			contentAvailable = false;
		}
	}

	const isBinary =
		(oldBuf !== null && isOpaque(oldBuf)) || (newBuf !== null && isOpaque(newBuf));

	let insertions = 0;
	let deletions = 0;
	if (contentAvailable && !isBinary) {
		// Cooperative: a pathological pair takes long, but never holds the
		// server's thread for more than a few milliseconds at a time.
		const counts = await countLineChangesAsync(
			oldBuf ? oldBuf.toString('utf8') : '',
			newBuf ? newBuf.toString('utf8') : ''
		);
		insertions = counts.additions;
		deletions = counts.deletions;
	}

	return { insertions, deletions, isBinary, contentAvailable };
}

/** An uncached source over any blob reader. */
export function statsFromBlobs(readBlob: (hash: string) => Promise<Buffer>): LineStatsSource {
	return (oldHash, newHash) => countPairFromBlobs(oldHash, newHash, readBlob);
}

/**
 * Turn a list of path changes into displayable rows, a deletion and a creation
 * that are really one move folded into a single `renamed` row (see
 * rename-detection.ts). A rename's +/- is old content against new content —
 * what the move changed, not the whole file twice.
 */
async function buildFiles(
	changes: PathChange[],
	statsFor: LineStatsSource,
	fingerprintOf: FingerprintSource
): Promise<TurnFileChange[]> {
	const renames = await detectRenames(changes, fingerprintOf);
	const renamedAway = new Set(renames.values());
	const files: TurnFileChange[] = [];

	for (let index = 0; index < changes.length; index++) {
		if (renamedAway.has(index)) continue;
		const change = changes[index];
		const from = renames.get(index);
		const source = from === undefined ? null : changes[from];
		const oldHash = source ? source.oldHash : change.oldHash;
		const { insertions, deletions, isBinary, contentAvailable } = await statsFor(
			oldHash,
			change.newHash
		);
		files.push({
			path: change.path,
			...(source ? { oldPath: source.path } : {}),
			status: source ? 'renamed' : statusOf(change.oldHash, change.newHash),
			insertions,
			deletions,
			isBinary,
			contentAvailable
		});
	}

	// Natural sort: a turn's file list is read as a checklist, and a stable order
	// is what lets the eye return to the same row after a refetch.
	files.sort((a, b) => naturalCompare(a.path, b.path));
	return files;
}

/**
 * Turn one checkpoint's `session_changes` into a displayable file list.
 *
 * Both sources are injected so this stays a pure function over its inputs —
 * the only I/O is what the caller hands in.
 */
export function buildTurnFiles(
	changes: SessionScopedChanges,
	statsFor: LineStatsSource,
	fingerprintOf: FingerprintSource
): Promise<TurnFileChange[]> {
	return buildFiles(
		Object.entries(changes).map(([path, change]) => ({ path, ...change })),
		statsFor,
		fingerprintOf
	);
}

/**
 * The prompt excerpt a turn row shows.
 *
 * Bounded because a single instruction can run to thousands of characters and
 * every turn of the chat is sent at once, but cut marks itself with an ellipsis:
 * a row that silently ends mid-sentence reads as the whole question.
 */
export function excerptPrompt(text: string, limit: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= limit) return trimmed;
	return `${trimmed.slice(0, limit).trimEnd()}…`;
}

/** Roll a turn's file list up into the numbers a turn header shows. */
export function summariseTurnFiles(files: TurnFileChange[]): {
	filesChanged: number;
	insertions: number;
	deletions: number;
} {
	let insertions = 0;
	let deletions = 0;
	for (const file of files) {
		insertions += file.insertions;
		deletions += file.deletions;
	}
	return { filesChanged: files.length, insertions, deletions };
}

/** One uninterrupted stretch of a file's history across consecutive turns. */
export interface ChangeRun {
	oldHash: string;
	newHash: string;
}

/**
 * Fold a chat's turns, oldest first, into each file's net change.
 *
 * Adding turns up is what the chat-level counter used to do, and it answered
 * a different question: a file edited in three turns had its lines counted
 * three times, and a file created then deleted again still counted as
 * changed. What a user means by "this chat changed N files" is the net, as
 * `git diff` from before the first turn would show it.
 *
 * A turn continues a run only when it starts where the previous one ended. A
 * gap means something else touched the file between turns (the user, git, a
 * different chat) and that edit is not this chat's to report — so the run
 * breaks there instead of silently spanning it.
 */
export function netChangeRuns(turns: SessionScopedChanges[]): Map<string, ChangeRun[]> {
	const runs = new Map<string, ChangeRun[]>();
	for (const changes of turns) {
		for (const [path, change] of Object.entries(changes)) {
			const list = runs.get(path) ?? [];
			const last = list[list.length - 1];
			if (last && last.newHash === change.oldHash) {
				last.newHash = change.newHash;
			} else {
				list.push({ oldHash: change.oldHash, newHash: change.newHash });
			}
			runs.set(path, list);
		}
	}

	for (const [path, list] of runs) {
		const effective = list.filter((run) => run.oldHash !== run.newHash);
		if (effective.length === 0) runs.delete(path);
		else runs.set(path, effective);
	}
	return runs;
}

/**
 * A chat's turns without what the user took back on their own: once a file is
 * back to before the chat, only what later turns did to it still counts.
 */
export function withoutUndoneFiles(turns: SessionScopedChanges[], undos: Array<SessionScopedChanges | undefined>): SessionScopedChanges[] {
	const undone = new Set<string>();
	const result: SessionScopedChanges[] = [];
	for (let i = turns.length - 1; i >= 0; i--) {
		for (const path of Object.keys(undos[i] ?? {})) undone.add(path);
		result.unshift(Object.fromEntries(Object.entries(turns[i]).filter(([path]) => !undone.has(path))));
	}
	return result;
}

/** One file over a whole chat: before its first change against after its last. */
export interface NetFileChange extends TurnFileChange {
	oldHash: string;
	newHash: string;
}

/**
 * What the chat changed, file by file.
 *
 * Renames are paired over the net, not per turn, so a file deleted in one turn
 * and recreated elsewhere in a later one is one move — as `git diff -M` from
 * before the first turn would report it.
 */
export async function netFileChanges(
	turns: SessionScopedChanges[],
	statsFor: LineStatsSource,
	fingerprintOf: FingerprintSource
): Promise<NetFileChange[]> {
	const runs = netChangeRuns(turns);
	const changes: PathChange[] = [];
	for (const [path, list] of runs) {
		// Each run is counted on its own, so a broken history adds up its parts.
		for (const run of list) changes.push({ path, ...run });
	}

	// A path with several runs is still one file, and a rename's old path is
	// not a file of its own.
	const byPath = new Map<string, NetFileChange>();
	for (const file of await buildFiles(changes, statsFor, fingerprintOf)) {
		const known = byPath.get(file.path);
		if (known) {
			known.oldPath ??= file.oldPath;
			known.insertions += file.insertions;
			known.deletions += file.deletions;
			known.isBinary ||= file.isBinary;
			known.contentAvailable &&= file.contentAvailable;
		} else {
			byPath.set(file.path, { ...file, oldHash: '', newHash: '' });
		}
	}
	for (const file of byPath.values()) {
		file.oldHash = runs.get(file.oldPath ?? file.path)![0].oldHash;
		file.newHash = runs.get(file.path)!.at(-1)!.newHash;
		if (!file.newHash) file.status = 'deleted';
		else if (file.oldPath) file.status = 'renamed';
		else file.status = statusOf(file.oldHash, file.newHash);
	}
	return [...byPath.values()];
}

/** The chat-level numbers: net files changed, and net lines in and out. */
export async function summariseNetChanges(
	turns: SessionScopedChanges[],
	statsFor: LineStatsSource,
	fingerprintOf: FingerprintSource
): Promise<{ filesChanged: number; insertions: number; deletions: number }> {
	return summariseTurnFiles(await netFileChanges(turns, statsFor, fingerprintOf));
}

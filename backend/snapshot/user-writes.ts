/**
 * What the user wrote themselves while a turn was running.
 *
 * Saving in Clopen's editor, deleting in the explorer or discarding in the Git
 * panel all pass through this server, so for those there is nothing to guess:
 * the write is the user's, even in the middle of the AI's work and even on a
 * file the AI is editing too. The same goes for what a restore of another chat
 * writes under a running turn.
 */

import type { FileMode, SessionScopedChanges } from '$shared/types/database/schema';

/** One write to a file: its content before and after ('' = absent). */
export interface OwnWrite {
	before: string;
	after: string;
	/** What the file was besides its content, where not plain. */
	beforeMode?: FileMode;
	afterMode?: FileMode;
}

/**
 * Take the user's writes out of a turn's changes, in place. Returns them, as
 * what changed outside the turn.
 *
 * With both sides at work on one file the turn keeps what came after the
 * user's last write — undoing it returns to the user's version — or, when the
 * user wrote last, what it did before that; the file then no longer is as the
 * AI left it, which an undo notices.
 */
export function splitOwnWrites(changes: SessionScopedChanges, writes: ReadonlyMap<string, OwnWrite[]>): SessionScopedChanges {
	const outside: SessionScopedChanges = {};
	for (const [path, own] of writes) {
		const change = changes[path];
		if (!change || own.length === 0) continue;

		const byTurn: Array<{ oldHash: string; newHash: string }> = [];
		let at = change.oldHash;
		for (const write of own) {
			if (at !== write.before) byTurn.push({ oldHash: at, newHash: write.before });
			at = write.after;
		}
		const wroteLast = at !== change.newHash;
		if (wroteLast) byTurn.push({ oldHash: at, newHash: change.newHash });

		if (byTurn.length === 0) {
			outside[path] = { oldHash: change.oldHash, newHash: change.newHash };
			delete changes[path];
			continue;
		}
		const last = byTurn[byTurn.length - 1];
		if (wroteLast) {
			outside[path] = { oldHash: change.oldHash, newHash: last.oldHash };
			changes[path] = { ...change, oldHash: last.oldHash };
		} else {
			outside[path] = { oldHash: last.newHash, newHash: change.newHash };
			changes[path] = { ...change, oldHash: byTurn[0].oldHash, newHash: last.newHash };
		}
	}
	return outside;
}

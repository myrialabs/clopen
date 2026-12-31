/**
 * What going back does to each file.
 *
 * The rule: only what this chat's AI changed in the turns being left goes
 * back, and only while the file still is as the AI left it. A file someone
 * built on since — the user's edit, another chat, a commit — is listed and
 * left alone unless ticked. Everything the AI did not change is not this
 * module's business at all.
 *
 * It works from the turns actually being left and entered, not from the
 * chat's whole history: a file an earlier turn changed is not involved in
 * undoing a later one.
 *
 * Pure: the snapshot service gathers the inputs from disk, git and the
 * database, which keeps every decision here testable on its own.
 */

import type { FileMode, SessionScopedChanges } from '$shared/types/database/schema';
import type { DeletedItem, RestoreChoice, RestoreEffect, RestoreItem, RestorePreview, RestoreState, UncoveredChange } from '$shared/types/restore';
import { RESTORE_LIST_LIMIT, RESTORE_STATES } from '$shared/types/restore';

/** One file the move from one point to another involves. */
export interface FileMove {
	/** The file at the point gone to; '' when it did not exist. */
	target: string;
	/** The file as this chat's turns left it. */
	expected: string;
	/** What the file was and is besides its content, where recorded. */
	targetMode?: FileMode;
	expectedMode?: FileMode;
	/** The turns' records of the file follow on from each other: nobody wrote it in between. */
	unbroken: boolean;
	/** A record says it may not have been this chat's AI. */
	unsure: boolean;
	/** The move only goes forward again: there is no later work of the AI to lose. */
	forward: boolean;
}

/** What the user took back on their own after one turn: path → what the turn left, what the file went back to. */
export type FileUndos = SessionScopedChanges;

/**
 * A chat's turns, oldest first, with the files taken back on their own as steps
 * between them: what a later turn did to such a file starts from there.
 *
 * `undos` is by turn, and only counts for a file that turn did change (storage
 * cleanup drops a turn's record). With `onlyBetween`, one that no later turn
 * built on is left out: undoing the turn then finds the file already changed
 * by the user, instead of putting an earlier change of the AI back.
 */
export function withFileUndos(turns: SessionScopedChanges[], undos: Array<FileUndos | undefined>, onlyBetween = false): SessionScopedChanges[] {
	return turns.flatMap((changes, i) => {
		const kept = Object.entries(undos[i] ?? {}).filter(([path]) =>
			path in changes && (!onlyBetween || turns.slice(i + 1).some((later) => path in later)));
		return kept.length > 0 ? [changes, Object.fromEntries(kept)] : [changes];
	});
}

/**
 * Every file the turns in `leaving` and `entering` changed (both oldest
 * first; they part at the same point of the chat) and where it has to go.
 */
export function fileMoves(leaving: SessionScopedChanges[], entering: SessionScopedChanges[]): Map<string, FileMove> {
	const paths = new Set([...leaving, ...entering].flatMap((changes) => Object.keys(changes)));
	const moves = new Map<string, FileMove>();
	for (const path of paths) {
		const left = leaving.flatMap((changes) => changes[path] ?? []);
		const entered = entering.flatMap((changes) => changes[path] ?? []);
		const follows = (list: typeof left) => list.every((change, i) => i === 0 || list[i - 1].newHash === change.oldHash);
		const target = entered.length > 0 ? entered[entered.length - 1].newHash : left[0].oldHash;
		const expected = left.length > 0 ? left[left.length - 1].newHash : entered[0].oldHash;
		moves.set(path, {
			target,
			expected,
			targetMode: entered.length > 0 ? entered[entered.length - 1].newMode : left[0].oldMode,
			expectedMode: left.length > 0 ? left[left.length - 1].newMode : entered[0].oldMode,
			unbroken: follows(left) && follows(entered)
				&& (left.length === 0 || entered.length === 0 || left[0].oldHash === entered[0].oldHash),
			unsure: [...left, ...entered].some((change) => change.unsure === true),
			forward: left.length === 0
		});
	}
	return moves;
}

export interface RestorePlanInput {
	moves: Map<string, FileMove>;
	/** Each file on disk now ('' = absent). A file missing here could not be read. */
	current: Map<string, string>;
	/** Files whose version on disk is in a commit. */
	committed: Set<string>;
	/** Files that could not be put back: no readable copy, or no right to write. */
	unavailable: Set<string>;
}

function effectOf(target: string, current: string): RestoreEffect {
	if (!target) return 'remove';
	return current ? 'edit' : 'bring-back';
}

/** The AI's changes as the dialog lists them, line counts left to the caller. */
export function planRestore(input: RestorePlanInput): RestoreItem[] {
	const items: RestoreItem[] = [];
	for (const [path, move] of input.moves) {
		const current = input.current.get(path);
		if (current === move.target) continue;
		let state: RestoreState = 'ready';
		if (current === undefined || input.unavailable.has(path)) state = 'unavailable';
		else if (current !== move.expected || !move.unbroken) state = 'changed';
		else if (move.unsure) state = 'unsure';
		else if (!move.forward && input.committed.has(path)) state = 'committed';
		items.push({
			path,
			effect: effectOf(move.target, current ?? move.expected),
			state,
			checked: state === 'ready',
			targetHash: move.target,
			insertions: null,
			deletions: null
		});
	}
	return items.sort((a, b) => a.path.localeCompare(b.path));
}

/** The dialog's view of a plan: counts always, the list unless it is too long. */
export function previewOf(
	items: RestoreItem[],
	{ deleted = [], uncovered = [], historyCleared = false }: { deleted?: DeletedItem[]; uncovered?: UncoveredChange[]; historyCleared?: boolean } = {}
): RestorePreview {
	const counts = Object.fromEntries(RESTORE_STATES.map((state) => [state, 0])) as RestorePreview['counts'];
	for (const item of items) counts[item.state]++;
	const tooMany = items.length > RESTORE_LIST_LIMIT;
	return { items: tooMany ? [] : items, deleted: deleted.slice(0, RESTORE_LIST_LIMIT), counts, tooMany, uncovered, historyCleared };
}

/** Whether one of the AI's changes goes back under `choice` (see RestoreChoice). */
export function isChosen(item: RestoreItem, choice: RestoreChoice | undefined, chosenPaths: Set<string> | null): boolean {
	if (item.state === 'unavailable') return false;
	if (chosenPaths) return chosenPaths.has(item.path);
	return choice?.groups?.[item.state] ?? item.checked;
}

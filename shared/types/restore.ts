/**
 * What going back to a point of a chat does to the files.
 *
 * Only what this chat's own AI changed is ever undone. The user's files and
 * another chat's work are neither touched nor listed. Of the AI's changes,
 * those that are plainly safe to undo are ticked; one that has been built on
 * since is listed unticked with the reason, so nothing disappears unnamed.
 */

/** What restoring the file does to it. */
export type RestoreEffect = 'edit' | 'remove' | 'bring-back';

/**
 * Why a file is ticked or not:
 * - `ready`: exactly as this chat's AI left it — undone unless unticked.
 * - `committed`: the AI's version is in a commit by now.
 * - `changed`: something else changed the file since the AI did.
 * - `unsure`: nothing shows it was this chat's AI that changed it.
 * - `unavailable`: it can't be put back (no stored copy, or not writable).
 */
export type RestoreState = 'ready' | 'committed' | 'changed' | 'unsure' | 'unavailable';

export const RESTORE_STATES: readonly RestoreState[] = ['ready', 'committed', 'changed', 'unsure', 'unavailable'];

export interface RestoreItem {
	path: string;
	effect: RestoreEffect;
	state: RestoreState;
	/** The default tick. */
	checked: boolean;
	/** The file at the point gone back to; '' when it did not exist. */
	targetHash: string;
	/** Lines the AI's change added and removed; null when not counted. */
	insertions: number | null;
	deletions: number | null;
}

/** A file deleted outside the chat since, which the timeline offers to bring back. */
export interface DeletedItem {
	path: string;
	/** Git has the file, so it can be brought back without Clopen too. */
	inGit: boolean;
	/** The default tick: only a file git cannot bring back. */
	checked: boolean;
	targetHash: string;
}

/** A change to a file that is too large for a checkpoint, or a database git ignores. */
export interface UncoveredChange {
	path: string;
	change: 'added' | 'edited' | 'deleted';
}

/** Above this many, files are not listed one by one — only whole groups are offered. */
export const RESTORE_LIST_LIMIT = 10_000;

export interface RestorePreview {
	/** The AI's changes. Empty when `tooMany`. */
	items: RestoreItem[];
	/** Files deleted outside the chat; only filled when asked for. */
	deleted: DeletedItem[];
	counts: Record<RestoreState, number>;
	tooMany: boolean;
	/** What the AI did to files no checkpoint keeps; it stays as it is. */
	uncovered: UncoveredChange[];
	/** Storage cleanup removed the file records of turns being undone: their changes stay. */
	historyCleared: boolean;
}

/**
 * Which listed files go back. `paths` is the dialog's checkboxes, exactly —
 * AI changes and deleted files alike. `groups` is for a list too long to
 * send: a state set to true or false goes back whole or not at all. Without
 * either, every AI change keeps its default and no deleted file comes back.
 */
export interface RestoreChoice {
	paths?: string[];
	groups?: Partial<Record<RestoreState, boolean>>;
}

/** Undoing one file: done, or why it needs a yes first. */
export type FileUndoResult = { done: true } | { done: false; reason: RestoreState };

export interface RestoreOutcome {
	/** Files written or removed. */
	filesRestored: number;
	/** Of those, files deleted outside the chat that came back. */
	broughtBack: number;
	/** The AI's changes that were left as they are. */
	kept: number;
	/** Files that were to go back and could not. */
	failed: string[];
}

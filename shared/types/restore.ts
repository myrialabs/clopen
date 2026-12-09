/**
 * What a restore asks the user about: the files that changed since the point
 * it goes back to WITHOUT this chat's AI doing it. The AI's own changes are
 * always undone and never listed.
 */

/** What happened to the file since the restore point. */
export type RestoreChange = 'added' | 'edited' | 'deleted';

/**
 * The dialog's rows. The user's own changes are grouped by what happened;
 * another chat's work is one group whatever it did.
 */
export type RestoreGroup = 'deleted' | 'edited' | 'added' | 'other-chat';

export const RESTORE_GROUPS: readonly RestoreGroup[] = ['deleted', 'edited', 'added', 'other-chat'];

export interface RestoreItem {
	path: string;
	change: RestoreChange;
	group: RestoreGroup;
	/** Git has the file, so it can be brought back without Clopen too. */
	inGit: boolean;
	/** Ticked by default: only a deleted file git cannot bring back. */
	checked: boolean;
	/** The file at the restore point; '' when it did not exist. */
	targetHash: string;
}

/** Above this many, files are not listed one by one — only whole groups are offered. */
export const RESTORE_LIST_LIMIT = 10_000;

export interface RestorePreview {
	/** Empty when `tooMany`. */
	items: RestoreItem[];
	counts: Record<RestoreGroup, { total: number; checked: number }>;
	tooMany: boolean;
}

/**
 * Which listed files go back. `paths` is the dialog's checkboxes, exactly.
 * `groups` is for a list too long to send: a group set to true or false goes
 * back whole or not at all, one left out keeps its defaults. Without either,
 * every file keeps its default.
 */
export interface RestoreChoice {
	paths?: string[];
	groups?: Partial<Record<RestoreGroup, boolean>>;
}

export interface RestoreOutcome {
	filesRestored: number;
	filesSkipped: number;
	/** Of the listed files: deleted ones brought back, added ones removed, edits undone. */
	broughtBack: number;
	removed: number;
	reverted: number;
}

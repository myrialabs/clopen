/**
 * How an editor header arranges itself in the width it measured.
 *
 * It used to switch to two rows at a fixed container width, so a 550px panel
 * put five small icons on a row of their own under a filename with room to
 * spare beside it. The header now asks the real question: do the title and
 * the controls fit side by side? Only when they do not does the bar move under
 * the title — and then it gets the whole width.
 */
import { ACTION_SLOT, actionWidth, type HeaderAction } from './header-actions';

/** Icon, the gap after it and enough of the filename to recognise it. */
export const TITLE_MIN = 160;

/** The divider between the change controls and the actions, with the space around it. */
export const DIVIDER_WIDTH = 25;

/** The gap between the title, the controls and Close. */
export const COLUMN_GAP = 8;

const CLOSE_WIDTH = 32;

/**
 * Beside the title the bar must still show this much of the actions — all of
 * them when they are few, otherwise two and the "⋯" — or it moves to its own
 * row, where everything fits more often than not.
 */
const INLINE_MIN_ACTIONS = ACTION_SLOT * 3;

export interface HeaderLayout {
	/** The controls sit on a row of their own under the title. */
	stacked: boolean;
	/** Pixels left for the actions; 0 until the header has measured. */
	room: number;
}

export function headerLayout(options: {
	/** The header's inner width. */
	width: number;
	/** What sits before the title, e.g. a back button. */
	leadingWidth: number;
	/** The change controls and the meta beside them. */
	leadWidth: number;
	actions: HeaderAction[];
	hasClose: boolean;
}): HeaderLayout {
	const { width, leadingWidth, leadWidth, actions, hasClose } = options;
	if (width <= 0) return { stacked: false, room: 0 };
	if (leadWidth === 0 && actions.length === 0) return { stacked: false, room: 0 };

	const total = actions.reduce((sum, action) => sum + actionWidth(action), 0);
	const divider = leadWidth > 0 && actions.length > 0 ? DIVIDER_WIDTH : 0;
	const inlineRoom =
		width -
		(TITLE_MIN + (leadingWidth > 0 ? leadingWidth + COLUMN_GAP : 0)) -
		COLUMN_GAP -
		(hasClose ? CLOSE_WIDTH + COLUMN_GAP : 0) -
		leadWidth -
		divider;

	if (inlineRoom >= Math.min(total, INLINE_MIN_ACTIONS)) {
		return { stacked: false, room: actions.length > 0 ? inlineRoom : 0 };
	}

	const stackedRoom = width - (leadWidth > 0 ? leadWidth + COLUMN_GAP : 0);
	return { stacked: true, room: actions.length > 0 ? Math.max(ACTION_SLOT, stackedRoom) : 0 };
}

/**
 * The folder a path sits in, for the line under the filename — the name is
 * already the title, so repeating it there says nothing. "" for a file at the
 * root of whatever the path is relative to.
 */
export function folderOf(path: string): string {
	const trimmed = path.replace(/[\\/]+$/, '');
	const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
	if (cut < 0) return '';
	if (cut === 0) return trimmed[0];
	return trimmed.slice(0, cut);
}

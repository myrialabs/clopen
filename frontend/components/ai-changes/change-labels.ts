/** How the Changes view names files and messages, the same in the list and over the diff. */

import { getGitStatusColor } from '$frontend/utils/git-status';
import type { TurnChanges, TurnFileChange } from '$frontend/utils/ai-change-index';

export function fileNameOf(path: string): string {
	return path.split('/').pop() || path;
}

export function dirOf(path: string): string {
	return path.split('/').slice(0, -1).join('/');
}

/** The letter git uses for the same change, so the two panels read alike. */
export function statusLabel(status: TurnFileChange['status']): string {
	return status === 'added' ? 'A' : status === 'deleted' ? 'D' : status === 'renamed' ? 'R' : 'M';
}

export function statusColor(status: TurnFileChange['status']): string {
	return getGitStatusColor(statusLabel(status));
}

/** A row's full path; for a move, both ends of it. */
export function pathTitle(file: TurnFileChange): string {
	return file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
}

/**
 * The faint text after a row's name. A move shows where it came from — just
 * the folder when the name stayed, the whole old path when it did not.
 */
export function rowHint(file: TurnFileChange): string {
	if (!file.oldPath) return dirOf(file.path);
	const from = fileNameOf(file.oldPath) === fileNameOf(file.path) ? dirOf(file.oldPath) || '/' : file.oldPath;
	return `${from} → ${dirOf(file.path) || '/'}`;
}

/** "14:32", with the day once that is not today. */
export function timeOf(iso: string, now = new Date()): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return '';
	const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	if (date.toDateString() === now.toDateString()) return time;
	return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** "message 3", or the reply being written. */
export function messageName(turn: TurnChanges): string {
	return turn.turnIndex === null ? 'the running reply' : `message ${turn.turnIndex}`;
}

/** The small line under a message: "#3 · 14:32". */
export function messageMeta(turn: TurnChanges): string {
	return turn.turnIndex === null ? 'Running now' : [`#${turn.turnIndex}`, timeOf(turn.timestamp)].filter(Boolean).join(' · ');
}

/** The change one message made to a file, under its name now or before a move. */
export function changeIn(turn: TurnChanges, file: TurnFileChange): TurnFileChange | undefined {
	return turn.files.find((entry) => entry.path === file.path)
		?? turn.files.find((entry) => entry.oldPath === file.path || (!!file.oldPath && entry.path === file.oldPath));
}

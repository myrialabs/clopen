/**
 * Restore, start to finish, the same from every button that offers it.
 *
 * 1. Ask the server which of the AI's changes go back and which stay.
 * 2. Ask the user — always from an Undo or the timeline, only when some
 *    file stays when editing a message (the edit itself is the confirmation).
 * 3. Restore, then say what happened with a way back (Undo, or Redo after
 *    an undone message) that stays until the chat moves on.
 */
import { snapshotService, type RestoreResult } from './snapshot.service';
import { askRestore, type RestoreKind } from '$frontend/stores/ui/restore-dialog.svelte';
import { withdrawUndone } from '$frontend/stores/ui/chat-input.svelte';
import { addNotification, removeNotification, showError, showSuccess, showWarning } from '$frontend/stores/ui/notification.svelte';
import { sessionState } from '$frontend/stores/core/sessions.svelte';
import { debug } from '$shared/utils/logger';
import type { RestoreChoice } from '$shared/types/restore';

/**
 * What the user wants restored, or null when they cancelled. `alwaysAsk`
 * shows the dialog even with nothing to decide, as a plain confirmation;
 * `quote` is the message being gone back to (or undone), shown in it. Throws
 * when the server can't tell what would happen to the files — going ahead
 * without knowing is how work got lost.
 */
export async function reviewRestore(
	sessionId: string,
	messageId: string,
	options: { alwaysAsk: boolean; quote?: string; kind?: RestoreKind }
): Promise<RestoreChoice | null> {
	const kind = options.kind ?? 'restore';
	const preview = await snapshotService.previewRestore(messageId, sessionId, kind === 'restore');
	const { ready, ...staying } = preview.counts;
	// Every file simply goes back: the defaults are the answer.
	const plain = Object.values(staying).every((count) => count === 0) && preview.uncovered.length === 0 && !preview.historyCleared;
	if (plain && !options.alwaysAsk) return {};
	return askRestore(sessionId, preview, kind, options.quote);
}

/** Each session's open "Restored · Undo" or "Message undone · Redo" notification. */
const undoNotices = new Map<string, string>();

/** The chat moved on (a message was sent): its restore can no longer be undone. */
export function dismissRestoreUndo(sessionId: string): void {
	const id = undoNotices.get(sessionId);
	if (!id) return;
	undoNotices.delete(sessionId);
	removeNotification(id);
}

function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

/** File names for a notification: the first few, then how many more. */
function someNames(paths: string[]): string {
	const names = paths.slice(0, 3).map((path) => path.split('/').pop());
	return paths.length > 3 ? `${names.join(', ')} and ${paths.length - 3} more` : names.join(', ');
}

/** Name the files a restore was to put back and could not. */
export function warnFailedFiles(result: RestoreResult): void {
	if (result.failed.length === 0) return;
	showWarning(
		`Could not put back ${plural(result.failed.length, 'file', 'files')}`,
		`Still as before: ${someNames(result.failed)}. Check that you can write to them.`,
		12000
	);
}

/** Say what a restore did, with a way back while it can be taken back. */
export function announceRestore(sessionId: string, result: RestoreResult, kind: RestoreKind = 'restore'): void {
	const undoing = kind === 'undo';
	const title = undoing ? 'Message undone' : 'Restored';
	const wentBack = result.filesRestored - result.broughtBack;
	const message = [
		wentBack > 0 ? `${plural(wentBack, 'file', 'files')} went back` : '',
		result.broughtBack > 0 ? `${plural(result.broughtBack, 'deleted file', 'deleted files')} brought back` : '',
		result.kept > 0 ? `${plural(result.kept, 'file', 'files')} kept` : ''
	].filter(Boolean).join(' · ') || 'No files were changed.';

	warnFailedFiles(result);
	dismissRestoreUndo(sessionId);
	if (!result.canUndo) {
		showSuccess(title, message);
		return;
	}
	offerUndo(sessionId, title, message, kind);
}

/** A notification with the way back. Stays until the chat moves on, the user takes it, or closes it. */
function offerUndo(sessionId: string, title: string, message: string, kind: RestoreKind): void {
	const notice = addNotification({
		type: 'success',
		title,
		message,
		duration: 0,
		actions: [{ label: kind === 'undo' ? 'Redo' : 'Undo', action: () => void undoRestore(sessionId, kind) }],
		onDismiss: () => {
			undoNotices.delete(sessionId);
			localStorage.setItem(DISMISSED_KEY + sessionId, String(Date.now()));
		}
	});
	undoNotices.set(sessionId, notice.id);
}

/** Remembers when the way back of a chat was closed, so a reload does not bring it up again. */
const DISMISSED_KEY = 'clopen-restore-undo-dismissed:';

/**
 * Offer the way back again on opening a chat whose last restore can still be
 * taken back: the page was reloaded, or the server restarted, since.
 */
export async function resumeRestoreUndo(sessionId: string): Promise<void> {
	if (undoNotices.has(sessionId)) return;
	try {
		const pending = await snapshotService.pendingUndo(sessionId);
		if (!pending || undoNotices.has(sessionId) || sessionState.currentSession?.id !== sessionId) return;
		if (Number(localStorage.getItem(DISMISSED_KEY + sessionId)) > pending.at) return;
		if (pending.kind === 'undo') offerUndo(sessionId, 'Message undone', 'You can still bring it back, with its file changes.', 'undo');
		else offerUndo(sessionId, 'Restored', 'You can still go back to how it was before.', 'restore');
	} catch (error) {
		debug.warn('snapshot', 'Could not check for a restore to take back:', error);
	}
}

async function undoRestore(sessionId: string, kind: RestoreKind): Promise<void> {
	undoNotices.delete(sessionId);
	try {
		const { kept } = await snapshotService.undoRestore(sessionId);
		const stayed = kept.length > 0 ? ` Kept, because you changed them since: ${someNames(kept)}.` : '';
		if (kind === 'undo') {
			// The message is in the chat again; its copy leaves the box.
			withdrawUndone(sessionId);
			showSuccess('Message is back', kept.length > 0 ? stayed.trim() : 'The chat and the files are as they were before the undo.');
			return;
		}
		showSuccess('Restore undone', kept.length > 0 ? stayed.trim() : 'The chat and the files are back to how they were before the restore.');
	} catch (error) {
		showError(kind === 'undo' ? 'Could not redo' : 'Could not undo', error instanceof Error ? error.message : undefined);
	}
}

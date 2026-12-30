/**
 * Restore, start to finish, the same from every button that offers it.
 *
 * 1. Ask the server what changed since the restore point without this chat's
 *    AI doing it.
 * 2. Ask the user — always from an Undo or the timeline, only when there is
 *    something to decide when editing a message (the edit itself is the
 *    confirmation).
 * 3. Restore, then say what happened with a way back (Undo, or Redo after
 *    an undone message) that stays until the chat moves on.
 */
import { snapshotService, type RestoreResult } from './snapshot.service';
import { askRestore, type RestoreKind } from '$frontend/stores/ui/restore-dialog.svelte';
import { withdrawUndone } from '$frontend/stores/ui/chat-input.svelte';
import { addNotification, removeNotification, showError, showSuccess } from '$frontend/stores/ui/notification.svelte';
import { debug } from '$shared/utils/logger';
import type { RestoreChoice, RestorePreview } from '$shared/types/restore';

const EMPTY_PREVIEW: RestorePreview = {
	items: [],
	counts: { deleted: { total: 0, checked: 0 }, edited: { total: 0, checked: 0 }, added: { total: 0, checked: 0 }, 'other-chat': { total: 0, checked: 0 } },
	tooMany: false
};

/**
 * What the user wants restored, or null when they cancelled. `alwaysAsk`
 * shows the dialog even with nothing to decide, as a plain confirmation;
 * `quote` is the message being gone back to (or undone), shown in it.
 */
export async function reviewRestore(
	sessionId: string,
	messageId: string,
	options: { alwaysAsk: boolean; quote?: string; kind?: RestoreKind }
): Promise<RestoreChoice | null> {
	let preview = EMPTY_PREVIEW;
	try {
		preview = await snapshotService.previewRestore(messageId, sessionId);
	} catch (error) {
		debug.warn('snapshot', 'Restore preview failed; asking without the file list:', error);
	}
	const listed = Object.values(preview.counts).reduce((sum, count) => sum + count.total, 0);
	// Nothing to decide: the defaults are the answer.
	if (listed === 0 && !options.alwaysAsk) return {};
	return askRestore(sessionId, preview, options.kind ?? 'restore', options.quote);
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

/** Say what a restore did, with a way back while it can be taken back. */
export function announceRestore(sessionId: string, result: RestoreResult, kind: RestoreKind = 'restore'): void {
	const undoing = kind === 'undo';
	const title = undoing ? 'Message undone' : 'Restored';
	const parts = [
		result.broughtBack > 0 ? `${plural(result.broughtBack, 'deleted file', 'deleted files')} brought back` : '',
		result.removed > 0 ? `${plural(result.removed, 'file', 'files')} removed` : '',
		result.reverted > 0 ? `${plural(result.reverted, 'edit', 'edits')} undone` : ''
	].filter(Boolean);
	const message = parts.length > 0
		? parts.join(' · ')
		: undoing
			? 'The chat and the AI\'s file changes went back to before it.'
			: 'The chat and the AI\'s file changes went back to this point.';

	dismissRestoreUndo(sessionId);
	if (!result.canUndo) {
		showSuccess(title, message);
		return;
	}
	const notice = addNotification({
		type: 'success',
		title,
		message,
		// Stays until the chat moves on, the user undoes it, or dismisses it.
		duration: 0,
		actions: [{ label: undoing ? 'Redo' : 'Undo', action: () => void undoRestore(sessionId, kind) }]
	});
	undoNotices.set(sessionId, notice.id);
}

async function undoRestore(sessionId: string, kind: RestoreKind): Promise<void> {
	undoNotices.delete(sessionId);
	try {
		await snapshotService.undoRestore(sessionId);
		if (kind === 'undo') {
			// The message is in the chat again; its copy leaves the box.
			withdrawUndone(sessionId);
			showSuccess('Message is back', 'The chat and the files are as they were before the undo.');
			return;
		}
		showSuccess('Restore undone', 'The chat and the files are back to how they were before the restore.');
	} catch (error) {
		showError(kind === 'undo' ? 'Could not redo' : 'Could not undo', error instanceof Error ? error.message : undefined);
	}
}

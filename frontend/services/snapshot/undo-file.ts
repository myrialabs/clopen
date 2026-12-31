/**
 * Undoing one file of a chat from the Changes view: it goes back to before the
 * chat, and the messages stay. A file that is no longer as the AI left it is
 * only touched after the user said yes to that.
 */

import { snapshotService, type RestoreState } from './snapshot.service';
import { showConfirm } from '$frontend/stores/ui/dialog.svelte';
import { addNotification, removeNotification, showError, showSuccess, showWarning } from '$frontend/stores/ui/notification.svelte';
import type { TurnFileChange } from '$frontend/utils/ai-change-index';

const WHY: Partial<Record<RestoreState, string>> = {
	committed: "The AI's change is already in a commit. Undoing it leaves a new uncommitted change.",
	changed: 'The file was changed again after the AI did. Undoing it takes those later edits back too.',
	unsure: 'It is not certain that the AI made this change. It may be yours.'
};

const nameOf = (path: string) => path.split('/').pop() || path;
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : undefined);

/** Returns whether the file went back. */
export async function undoChangedFile(sessionId: string, file: TurnFileChange): Promise<boolean> {
	const name = nameOf(file.path);
	const paths = file.oldPath ? [file.path, file.oldPath] : [file.path];
	try {
		let result = await snapshotService.undoFiles(sessionId, paths);
		if (!result.done) {
			const yes = await showConfirm({
				title: `Undo ${name} anyway?`,
				message: (result.reason && WHY[result.reason]) || 'The file is no longer as the AI left it.',
				type: 'warning',
				confirmText: 'Undo file',
				cancelText: 'Keep it'
			});
			if (!yes) return false;
			result = await snapshotService.undoFiles(sessionId, paths, true);
		}
	} catch (error) {
		showError(`Could not undo ${name}`, reasonOf(error));
		return false;
	}

	const notice = addNotification({
		type: 'success',
		title: `${name} is back to before this chat`,
		actions: [
			{
				label: 'Redo',
				action: () => {
					removeNotification(notice.id);
					void redoChangedFile(sessionId, file);
				}
			}
		]
	});
	return true;
}

/** Give an undone file the AI's changes again. */
export async function redoChangedFile(sessionId: string, file: TurnFileChange): Promise<void> {
	const name = nameOf(file.path);
	try {
		const { kept } = await snapshotService.redoFiles(sessionId, file.oldPath ? [file.path, file.oldPath] : [file.path]);
		if (kept.length > 0) showWarning(`${name} was left as it is`, 'It changed after the undo.');
		else showSuccess(`${name} has the AI's changes again`);
	} catch (error) {
		showError(`Could not redo ${name}`, reasonOf(error));
	}
}

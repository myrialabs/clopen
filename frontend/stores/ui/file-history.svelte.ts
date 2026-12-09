/**
 * File History Store
 *
 * Drives the modal listing the commits that changed one file or folder. It
 * opens from the Git panel's file rows and from the editor's blame, so it is
 * a modal of its own rather than a mode of the Git panel's History tab, which
 * may not be in the layout when the editor asks.
 */

interface FileHistoryState {
	/** Workspace-relative path, or null when the modal is closed. */
	path: string | null;
	/** Commit to select once the list is in; the newest otherwise. */
	commitHash: string | null;
	/** Bumped on every open, so reopening the same path reloads it. */
	token: number;
}

export const fileHistoryState = $state<FileHistoryState>({
	path: null,
	commitHash: null,
	token: 0
});

export function openFileHistory(path: string, options: { commitHash?: string } = {}): void {
	if (!path) return;
	fileHistoryState.path = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
	fileHistoryState.commitHash = options.commitHash ?? null;
	fileHistoryState.token++;
}

export function closeFileHistory(): void {
	fileHistoryState.path = null;
	fileHistoryState.commitHash = null;
}

/**
 * The restore dialog, one for the whole app.
 *
 * Every way into a restore — a message's Undo button, the timeline, editing
 * a message — asks the same question the same way, so they share this store
 * and one dialog mounted in ModalProvider (see restore-flow.ts).
 */
import type { RestoreChoice, RestorePreview } from '$shared/types/restore';

/**
 * How the user got here, which decides the words: `restore` goes back TO a
 * point picked in the timeline, `undo` takes back a message and what follows,
 * `edit` replaces a message with its new version.
 */
export type RestoreKind = 'restore' | 'undo' | 'edit';

interface RestoreRequest {
	sessionId: string;
	preview: RestorePreview;
	kind: RestoreKind;
	/** The message being gone back to, or undone, quoted. */
	quote?: string;
	resolve: (choice: RestoreChoice | null) => void;
}

const state = $state<{ request: RestoreRequest | null }>({ request: null });

/** Show the dialog; resolves with the user's choice, or null when cancelled. */
export function askRestore(sessionId: string, preview: RestorePreview, kind: RestoreKind, quote?: string): Promise<RestoreChoice | null> {
	// A dialog already open is answered "cancel" — the newer question wins.
	state.request?.resolve(null);
	return new Promise((resolve) => {
		state.request = { sessionId, preview, kind, quote, resolve };
	});
}

export function answerRestore(choice: RestoreChoice | null): void {
	const request = state.request;
	state.request = null;
	request?.resolve(choice);
}

export const restoreDialog = {
	get request() {
		return state.request;
	}
};

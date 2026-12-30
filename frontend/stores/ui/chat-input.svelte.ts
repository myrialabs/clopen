/**
 * Chat Input State Store
 * Manages the chat input text and focus state
 */

import type { ContextSource } from '$shared/types/mentions';

/**
 * Text and attachments on their way into a session's message box: a message
 * that never reached the server, or something sent over from elsewhere in the
 * app, like a preview screenshot.
 */
export interface ComposerAddition {
	chatSessionId: string;
	text: string;
	/** By the stored id when uploaded, else by their bytes (base64 `data`). */
	attachments: { fileName: string; mediaType: string; data?: string; blob?: string; size?: number; context?: ContextSource }[];
	/**
	 * Sent over as a mention (an editor selection, a page element): its `@N`
	 * is written into the text, the way picking it from `@` would.
	 */
	mention?: boolean;
}

interface ChatInputState {
	text: string;
	shouldFocus: boolean;
	/** Waiting for their session's composer; see addToComposer. */
	pending: ComposerAddition[];
	/** Undone messages on their way back into the box; see returnUndone. */
	undone: UndoneReturn[];
}

/** An undone message for a session's box, or null to take the last one out again (Redo). */
interface UndoneReturn {
	chatSessionId: string;
	content: Pick<ComposerAddition, 'text' | 'attachments'> | null;
}

// Create reactive state
const state = $state<ChatInputState>({
	text: '',
	shouldFocus: false,
	pending: [],
	undone: []
});

/**
 * Set input text and optionally focus
 */
export function setInputText(text: string, focus: boolean = true) {
	state.text = text;
	state.shouldFocus = focus;
}

/**
 * Clear input text
 */
export function clearInput() {
	state.text = '';
	state.shouldFocus = false;
}

/**
 * Put text and attachments into a session's message box — a message that was
 * never sent, so nothing the user wrote is lost, or a screenshot to send.
 * Added to what is already there, never in place of it; picked up when that
 * session's composer is on screen.
 */
export function addToComposer(addition: ComposerAddition) {
	state.pending.push(addition);
}

/** Take the pending additions of a session out, oldest first. */
export function takeComposerAdditions(chatSessionId: string): ComposerAddition[] {
	const taken = state.pending.filter((m) => m.chatSessionId === chatSessionId);
	if (taken.length > 0) state.pending = state.pending.filter((m) => m.chatSessionId !== chatSessionId);
	return taken;
}

/**
 * What an undo put in each session's box. While the box still holds exactly
 * that, it is not the user's draft: the next undo replaces it and a Redo
 * empties it. Kept here because the box is remounted when a chat empties.
 */
const undoneFills = new Map<string, { text: string; files: number }>();

/**
 * Give an undone message back to its session's message box, to fix and send
 * again. Only into an empty box: a draft being written is never replaced.
 */
export function returnUndone(chatSessionId: string, content: Pick<ComposerAddition, 'text' | 'attachments'>) {
	state.undone.push({ chatSessionId, content });
}

/** The undo was taken back: take its message out of the box again, unless it was changed. */
export function withdrawUndone(chatSessionId: string) {
	state.undone.push({ chatSessionId, content: null });
}

/**
 * What the box of a session should hold after the undos waiting for it, or
 * null to leave it as it is. `current` is what it holds now.
 */
export function takeUndone(
	chatSessionId: string,
	current: { text: string; files: number }
): Pick<ComposerAddition, 'text' | 'attachments'> | null {
	const last = state.undone.filter((entry) => entry.chatSessionId === chatSessionId).at(-1);
	if (!last) return null;
	state.undone = state.undone.filter((entry) => entry.chatSessionId !== chatSessionId);

	const fill = undoneFills.get(chatSessionId);
	const untouched = !!fill && fill.text === current.text && fill.files === current.files;
	undoneFills.delete(chatSessionId);
	const empty = !current.text.trim() && current.files === 0;
	if (last.content === null) return untouched ? { text: '', attachments: [] } : null;
	if (!empty && !untouched) return null;
	undoneFills.set(chatSessionId, { text: last.content.text, files: last.content.attachments.length });
	return last.content;
}

/**
 * Reset focus flag after focusing
 */
export function resetFocus() {
	state.shouldFocus = false;
}

// Export reactive state
export const chatInputState = state;
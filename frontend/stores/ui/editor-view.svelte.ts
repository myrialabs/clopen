/**
 * Editor View Store
 *
 * How the code editor shows a file, whichever file it is: whether long lines
 * wrap, and whether the function or block being scrolled through stays pinned
 * at the top. Remembered on this device.
 */

const STORAGE_KEY = 'clopen:editor-view';

interface EditorView {
	wordWrap: boolean;
	stickyScroll: boolean;
}

const DEFAULTS: EditorView = { wordWrap: false, stickyScroll: true };

function readStored(): EditorView {
	try {
		const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<EditorView>;
		return {
			wordWrap: typeof stored.wordWrap === 'boolean' ? stored.wordWrap : DEFAULTS.wordWrap,
			stickyScroll: typeof stored.stickyScroll === 'boolean' ? stored.stickyScroll : DEFAULTS.stickyScroll
		};
	} catch {
		return { ...DEFAULTS };
	}
}

export const editorView = $state<EditorView>(readStored());

export function setEditorView(change: Partial<EditorView>): void {
	Object.assign(editorView, change);
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(editorView));
	} catch {
		// Private mode — the choice still holds for this session.
	}
}

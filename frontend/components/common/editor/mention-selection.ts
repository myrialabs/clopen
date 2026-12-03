/**
 * "Mention in chat" for an editor: the selected lines go into the open chat's
 * message box as an `@N`, the way picking them from `@` would. Unsaved edits
 * included — it is what the user is looking at.
 *
 * Offered the way every selection in the app offers it: a button over the
 * editor while something is selected (MentionSelectionButton), the context
 * menu, and ⌘⇧M / Ctrl+Shift+M.
 */

import type { editor } from 'monaco-editor';
import { mentionCode } from '$frontend/services/chat/mentions';

export interface MentionInfo {
	path?: string;
	language?: string;
	/** For a buffer holding only some of a file's lines (a diff of hunks): its line → the file's. */
	lineNumbers?: number[];
}

/** Send what is selected in `target` — or the line the cursor is on. */
function mentionFrom(target: editor.ICodeEditor, info: MentionInfo) {
	const model = target.getModel();
	const selection = target.getSelection();
	if (!model || !selection) return;
	// No selection: the line the cursor is on.
	const range = selection.isEmpty()
		? { startLineNumber: selection.startLineNumber, startColumn: 1, endLineNumber: selection.startLineNumber, endColumn: model.getLineMaxColumn(selection.startLineNumber) }
		: selection;
	// A selection ending at column 1 does not take that line.
	const endLine = range.endColumn === 1 && range.endLineNumber > range.startLineNumber ? range.endLineNumber - 1 : range.endLineNumber;
	const { path, language, lineNumbers } = info;
	const fileLine = (line: number) => lineNumbers?.[line - 1] ?? line;
	mentionCode({
		path,
		language: language ?? model.getLanguageId(),
		text: model.getValueInRange(range),
		startLine: fileLine(range.startLineNumber),
		endLine: fileLine(endLine)
	});
}

/**
 * Add the action to `target`. `onSelection` hears, whenever the selection
 * changes, how to send it — or null when nothing is selected — for the
 * button drawn over the editor.
 */
export function addMentionAction(
	target: editor.IStandaloneCodeEditor,
	info: () => MentionInfo,
	onSelection?: (mention: (() => void) | null) => void
): { dispose(): void } {
	const mention = () => mentionFrom(target, info());
	const disposables: Array<{ dispose(): void }> = [];
	// The chord, written without importing Monaco's enums: ⌘ on macOS, Ctrl elsewhere.
	const CTRL_CMD = 2048;
	const SHIFT = 1024;
	const KEY_M = 43;
	disposables.push(
		target.addAction({
			id: 'clopen.mention-in-chat',
			label: 'Mention in chat',
			keybindings: [CTRL_CMD | SHIFT | KEY_M],
			contextMenuGroupId: '9_cutcopypaste',
			contextMenuOrder: 10,
			run: mention
		})
	);
	if (onSelection) {
		const report = () => {
			const selection = target.getSelection();
			onSelection(selection && !selection.isEmpty() ? mention : null);
		};
		disposables.push(target.onDidChangeCursorSelection(report), target.onDidChangeModel(report));
		report();
	}
	return {
		dispose() {
			for (const disposable of disposables) disposable.dispose();
			onSelection?.(null);
		}
	};
}

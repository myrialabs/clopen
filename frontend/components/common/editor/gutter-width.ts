/**
 * How wide the line-number gutter is.
 *
 * Monaco has one number for it, `lineNumbersMinChars`, and two parts of the
 * editor want a say: the editor itself gives up spare digits on a narrow
 * panel, and blame puts a column of authors in front of the digits. Each sets
 * its own part here, so neither overwrites the other.
 */
import type { editor } from 'monaco-editor';

interface GutterParts {
	digits: number;
	column: number;
}

const parts = new WeakMap<editor.IStandaloneCodeEditor, GutterParts>();

export function setGutterWidth(target: editor.IStandaloneCodeEditor, change: Partial<GutterParts>): void {
	const next = { digits: 5, column: 0, ...parts.get(target), ...change };
	parts.set(target, next);
	// Monaco widens the gutter for a long file by itself, but only up to the
	// digits — with a column in front, that room has to be asked for.
	const lineDigits = String(target.getModel()?.getLineCount() ?? 1).length;
	const digits = next.column > 0 ? Math.max(next.digits, lineDigits + 1) : next.digits;
	target.updateOptions({ lineNumbersMinChars: digits + next.column });
}

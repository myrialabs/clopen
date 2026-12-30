import { describe, expect, test } from 'bun:test';
import { isNewFileKeyCombo } from './platform';

/** A key press inside elements matching `within`. Off a Mac, as in this runner. */
function press(init: Partial<KeyboardEvent>, within: string[] = []): KeyboardEvent {
	const target = {
		closest: (selector: string) => (selector.split(',').some((part) => within.includes(part.trim())) ? {} : null)
	};
	return {
		key: 'n', code: 'KeyN', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false,
		target, ...init
	} as unknown as KeyboardEvent;
}

describe('new untitled file shortcut', () => {
	test('takes Ctrl+N and Alt+N', () => {
		expect(isNewFileKeyCombo(press({ ctrlKey: true }))).toBe(true);
		expect(isNewFileKeyCombo(press({ altKey: true, key: 'Dead' }))).toBe(true);
	});

	test('leaves other keys alone, wherever the layout puts them', () => {
		expect(isNewFileKeyCombo(press({}))).toBe(false);
		expect(isNewFileKeyCombo(press({ ctrlKey: true, key: 'b' }))).toBe(false);
		expect(isNewFileKeyCombo(press({ ctrlKey: true, shiftKey: true }))).toBe(false);
		// AltGr arrives as Ctrl+Alt.
		expect(isNewFileKeyCombo(press({ ctrlKey: true, altKey: true }))).toBe(false);
	});

	test('does not interrupt a terminal or typing outside the editor', () => {
		expect(isNewFileKeyCombo(press({ ctrlKey: true }, ['.xterm']))).toBe(false);
		expect(isNewFileKeyCombo(press({ altKey: true }, ['textarea']))).toBe(false);
		expect(isNewFileKeyCombo(press({ altKey: true }, ['textarea', '.monaco-editor']))).toBe(true);
	});
});

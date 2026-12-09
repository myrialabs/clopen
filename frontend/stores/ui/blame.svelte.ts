/**
 * Blame Store
 *
 * Whether the editor shows who last changed every line, or only the line
 * under the cursor. One switch for every editor, like a view setting: a
 * reader who turned it on to read one file usually wants it on the next.
 * Remembered on this device.
 */

const STORAGE_KEY = 'clopen:blame-full-file';

function readStored(): boolean {
	try {
		return typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === '1';
	} catch {
		return false;
	}
}

export const blameState = $state<{ fullFile: boolean }>({ fullFile: readStored() });

export function setBlameFullFile(on: boolean): void {
	blameState.fullFile = on;
	try {
		localStorage.setItem(STORAGE_KEY, on ? '1' : '0');
	} catch {
		// Private mode — the switch still works for this session.
	}
}

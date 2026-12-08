/**
 * A language picked by hand for a file, when the name says the wrong thing
 * (a config file without an extension, a script named `.txt`). Kept per path
 * for the session, so switching tabs does not undo the choice.
 */
import { SvelteMap } from 'svelte/reactivity';

const overrides = new SvelteMap<string, string>();

export function languageOverride(path: string): string | undefined {
	return overrides.get(path);
}

/** `null` goes back to what the file name says. */
export function setLanguageOverride(path: string, language: string | null): void {
	if (language === null) overrides.delete(path);
	else overrides.set(path, language);
}

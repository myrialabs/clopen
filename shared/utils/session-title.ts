/** Rules for a session name typed by the user, shared by the dialog and the server. */

export const SESSION_TITLE_MAX = 120;

/** On one line, without the spaces around it. */
function cleaned(title: string): string {
	return title.replace(/\s+/g, ' ').trim();
}

/** What is wrong with a typed name, or null when it can be saved. */
export function sessionTitleProblem(title: string): 'empty' | 'too-long' | null {
	const clean = cleaned(title);
	if (!clean) return 'empty';
	return clean.length > SESSION_TITLE_MAX ? 'too-long' : null;
}

/** The name as it is saved. Throws when it can't be. */
export function normalizeSessionTitle(title: string): string {
	const problem = sessionTitleProblem(title);
	if (problem === 'empty') throw new Error('Session name cannot be empty');
	if (problem === 'too-long') throw new Error(`Session name cannot be longer than ${SESSION_TITLE_MAX} characters`);
	return cleaned(title);
}

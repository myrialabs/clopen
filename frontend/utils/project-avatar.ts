/**
 * Two letters and a colour per project, the same wherever a project is listed.
 * Letters are unique across the list ("clicktrainer" and "clicklander" become Ct
 * and Cl, not Cl and Cl), and the colour follows the name, so a project keeps it.
 */

const COLOURS = [
	'bg-violet-500/15 text-violet-700 dark:text-violet-300',
	'bg-sky-500/15 text-sky-700 dark:text-sky-300',
	'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
	'bg-amber-500/15 text-amber-700 dark:text-amber-300',
	'bg-rose-500/15 text-rose-700 dark:text-rose-300',
	'bg-teal-500/15 text-teal-700 dark:text-teal-300',
	'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300',
	'bg-orange-500/15 text-orange-700 dark:text-orange-300'
];

export interface ProjectAvatar {
	initials: string;
	colour: string;
}

interface NamedProject {
	id: string;
	name: string;
}

function hash(text: string): number {
	let value = 0;
	for (const char of text) value = (value * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
	return value;
}

const letters = (name: string) => [...name.replace(/[^\p{L}\p{N}]+/gu, '')];

function defaultInitials(name: string): string {
	const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	return words.length >= 2 ? letters(words[0])[0] + letters(words[1])[0] : letters(name).slice(0, 2).join('');
}

/** The first letter, and the first one after it where this name parts from every other. */
function tellingInitials(name: string, others: string[]): string {
	const own = letters(name.toLowerCase());
	const rest = others.map((other) => letters(other.toLowerCase()));
	const at = own.findIndex((char, index) => index > 0 && rest.every((other) => other[index] !== char));
	return at > 0 ? own[0] + own[at] : own.slice(0, 2).join('');
}

const tidy = (initials: string) => (initials ? initials.charAt(0).toUpperCase() + initials.slice(1).toLowerCase() : '?');

export function projectAvatars(projects: NamedProject[]): Map<string, ProjectAvatar> {
	const byInitials = new Map<string, NamedProject[]>();
	for (const project of projects) {
		const key = defaultInitials(project.name).toLowerCase();
		byInitials.set(key, [...(byInitials.get(key) ?? []), project]);
	}
	const avatars = new Map<string, ProjectAvatar>();
	for (const [key, group] of byInitials) {
		for (const project of group) {
			const others = group.filter((other) => other.id !== project.id && other.name !== project.name).map((other) => other.name);
			avatars.set(project.id, {
				initials: tidy(others.length > 0 ? tellingInitials(project.name, others) : key),
				colour: COLOURS[hash(project.name) % COLOURS.length]
			});
		}
	}
	return avatars;
}

/** Names used by more than one project, which need their path to be told apart. */
export function sharedProjectNames(projects: NamedProject[]): Set<string> {
	const seen = new Set<string>();
	const shared = new Set<string>();
	for (const { name } of projects) (seen.has(name) ? shared : seen).add(name);
	return shared;
}

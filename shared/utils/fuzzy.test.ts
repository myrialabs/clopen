import { describe, expect, test } from 'bun:test';
import { bestFuzzyScore, searchScore } from './fuzzy';

const OPTIONAL = new Set(['open', 'show', 'turn', 'off', 'on']);

// What the theme command carries while dark mode is on: it offers the way out.
const themeInDark = ['Switch to Light Mode', 'Use the light theme', 'theme', 'dark', 'light', 'mode'];
const notes = ['Notes', 'Project notes with images', 'note', 'memo'];

describe('searchScore', () => {
	test('single words score like bestFuzzyScore', () => {
		expect(searchScore('dark', themeInDark)).toBe(bestFuzzyScore('dark', themeInDark));
		expect(searchScore('zzz', themeInDark)).toBe(0);
	});

	test('spacing does not decide a match', () => {
		const theme = ['Theme', 'Dark mode', 'dark mode', 'light mode'];
		const ssh = ['SSH Client', 'Open a shell'];
		expect(searchScore('darkmode', theme)).toBeGreaterThanOrEqual(100);
		expect(searchScore('lightmode', theme)).toBeGreaterThanOrEqual(100);
		expect(searchScore('sshclient', ssh)).toBeGreaterThanOrEqual(100);
		expect(searchScore('ssh client', ['sshclient'])).toBeGreaterThan(0);
	});

	test('a stateful label does not hide the other state', () => {
		// Light mode on: the row still has to answer to "darkmode".
		const themeInLight = ['Theme', 'Light mode', 'dark mode', 'light mode'];
		expect(searchScore('darkmode', themeInLight)).toBeGreaterThanOrEqual(100);
		expect(searchScore('dark mode', themeInLight)).toBeGreaterThanOrEqual(100);
	});

	test('finds a command by words spread over its label and keywords', () => {
		// "dark mode" is not a phrase anywhere once the label reads "Light Mode".
		expect(bestFuzzyScore('dark mode', themeInDark)).toBe(0);
		expect(searchScore('dark mode', themeInDark)).toBeGreaterThan(0);
		expect(searchScore('mode dark', themeInDark)).toBeGreaterThan(0);
	});

	test('a phrase hit outranks the same words found apart', () => {
		const apart = ['Dark Theme', 'Toggle the mode'];
		expect(searchScore('light mode', themeInDark)).toBeGreaterThan(searchScore('dark mode', apart));
	});

	test('every word that is not optional has to match', () => {
		expect(searchScore('dark zzz', themeInDark)).toBe(0);
	});

	test('optional words are skipped when the item does not mention them', () => {
		expect(searchScore('xyzzy notes', notes)).toBe(0);
		expect(searchScore('xyzzy notes', notes, new Set(['xyzzy']))).toBeGreaterThan(0);
		expect(searchScore('open notes', notes, OPTIONAL)).toBeGreaterThan(0);
		expect(searchScore('turn off light', themeInDark, OPTIONAL)).toBeGreaterThan(0);
	});

	test('a query of only optional words falls back to the phrase match', () => {
		expect(searchScore('turn on', notes, OPTIONAL)).toBe(bestFuzzyScore('turn on', notes));
	});
});

import { describe, expect, it } from 'bun:test';
import { automaticSessionTitle, normalizeSessionTitle, SESSION_TITLE_MAX, sessionTitleProblem } from './session-title';

describe('session title', () => {
	it('saves a name on one line without surrounding spaces', () => {
		expect(normalizeSessionTitle('  Fix\n the   login ')).toBe('Fix the login');
	});

	it('refuses a name with nothing in it', () => {
		for (const blank of ['', '   ', '\n\t']) {
			expect(sessionTitleProblem(blank)).toBe('empty');
			expect(() => normalizeSessionTitle(blank)).toThrow('empty');
		}
	});

	it('takes the longest allowed name and refuses one character more', () => {
		const longest = 'a'.repeat(SESSION_TITLE_MAX);
		expect(normalizeSessionTitle(` ${longest} `)).toBe(longest);
		expect(sessionTitleProblem(`${longest}a`)).toBe('too-long');
		expect(() => normalizeSessionTitle(`${longest}a`)).toThrow('longer');
	});

	it('cuts a long first message for the automatic name', () => {
		expect(automaticSessionTitle('short')).toBe('short');
		expect(automaticSessionTitle('a'.repeat(81))).toBe(`${'a'.repeat(80)}...`);
	});
});

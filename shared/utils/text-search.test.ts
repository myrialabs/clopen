import { describe, expect, it } from 'bun:test';
import { findMatches, foldText, searchModes, searchWords, textMatcher, type SearchMode } from './text-search';

const marked = (text: string, query: string, mode: SearchMode = 'phrase') =>
	findMatches(text, query, mode).matches.map(({ start, end }) => text.slice(start, end));
const best = (text: string, query: string, mode: SearchMode) => {
	const { matches, best: at } = findMatches(text, query, mode);
	return at < 0 ? null : matches[at].start;
};

describe('a phrase', () => {
	it('is the words next to each other, not wherever they are', () => {
		const text = 'Paket di sini dikunci. Sandbox Chrome di Linux diuji.';
		expect(marked(text, 'sandbox chrome di linux')).toEqual(['Sandbox Chrome di Linux']);
		expect(textMatcher('sandbox chrome di linux', 'phrase')(foldText('Chrome di Linux, tanpa sandbox'))).toBe(false);
	});

	it('looks past markdown and line breaks between the words', () => {
		expect(marked('**Sandbox Chrome di `Linux`:** ok', 'sandbox chrome di linux')).toEqual(['Sandbox Chrome di `Linux']);
		expect(marked('sandbox\n  chrome', 'sandbox chrome')).toEqual(['sandbox\n  chrome']);
	});

	it('keeps repeated words and finds parts of a word', () => {
		expect(marked('day by day, by day', 'day by day')).toEqual(['day by day']);
		expect(marked('chat sessions', 'essio')).toEqual(['essio']);
	});

	it('marks the original text, accents and emoji included', () => {
		expect(marked('Café 🎉 CAFE cafés', 'cafe')).toEqual(['Café', 'CAFE', 'café']);
		expect(marked('cafe\u0301 now', 'cafe now')).toEqual(['cafe\u0301 now']);
	});
});

describe('separate words', () => {
	it('must all be there, each at the start of a word', () => {
		const match = textMatcher('login fix', 'words');
		expect(match(foldText('Fix the LOGIN bug'))).toBe(true);
		expect(match(foldText('prefix the login'))).toBe(false);
		// Only the last word may still be unfinished.
		expect(match(foldText('fixed the login'))).toBe(true);
		expect(match(foldText('fix the logins'))).toBe(false);
	});

	it('marks a word itself rather than words that start with it', () => {
		expect(marked('dikunci di sini, diuji', 'di sini', 'words')).toEqual(['di', 'sini']);
		expect(marked('inputs in line, input', 'line in', 'words')).toEqual(['in', 'line']);
		expect(marked('dikunci sini', 'di sini', 'words')).toEqual(['sini']);
	});

	it('looks first where the words are closest together', () => {
		const text = 'chrome one. two three four linux. five linux on chrome';
		expect(best(text, 'chrome linux', 'words')).toBe(text.lastIndexOf('linux'));
		expect(best('nothing', 'chrome linux', 'words')).toBeNull();
	});
});

describe('ways to search', () => {
	it('tries punctuation as typed before looking past it', () => {
		expect(searchModes('login bug')).toEqual(['phrase']);
		expect(searchModes('chat.service')).toEqual(['literal', 'phrase']);
		expect(searchModes('->')).toEqual(['literal']);
		expect(searchModes('  ')).toEqual([]);
		expect(searchModes('login bug', true)).toEqual(['phrase', 'words']);
		expect(searchModes('login', true)).toEqual(['phrase']);
	});

	it('takes punctuation literally, never as an expression', () => {
		expect(marked('a.b axb C++ (x)', 'a.b', 'literal')).toEqual(['a.b']);
		expect(marked('a.b axb C++ (x)', 'c++ (x)', 'literal')).toEqual(['C++ (x)']);
	});

	it('cuts words like the full-text index', () => {
		expect(searchWords('chat.service  -> chat')).toEqual(['chat', 'service']);
	});
});

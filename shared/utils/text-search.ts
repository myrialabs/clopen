/**
 * Finding what was typed in a text, in any case and with or without accents. The
 * server picks the messages with it and the chat marks the words with it, so the two always agree on what a match is.
 */

/** More words than this narrow nothing down any further. */
const MAX_TERMS = 12;

const ASCII_ONLY = /^[\x00-\x7f]*$/;

/** The text without case and accents. Its length can differ from the original. */
export function foldText(text: string): string {
	if (ASCII_ONLY.test(text)) return text.toLowerCase();
	return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const WORD_BREAK = /[^\p{L}\p{N}\p{M}]+/u;

/**
 * Letters and digits only, the way the full-text index cuts words:
 * `chat.service` is `chat` and `service`.
 */
export function searchWords(query: string): string[] {
	return [...new Set(phraseWords(query))].slice(0, MAX_TERMS);
}

/** The same, in the order typed and with repeats: "day by day" is three words. */
export function phraseWords(query: string): string[] {
	return query.split(WORD_BREAK).map(foldText).filter(Boolean);
}

/**
 * The words to look for apart from each other. `open` marks the last one typed,
 * which may still be the start of a word; the others are whole ("1" is not "10").
 */
export function looseWords(query: string): Array<{ word: string; open: boolean }> {
	const last = phraseWords(query).at(-1);
	return searchWords(query).map((word) => ({ word, open: word === last }));
}

/**
 * How closely a text has to follow what was typed:
 *  - `literal`: exactly that, punctuation too (`->`, `chat.service`);
 *  - `phrase`: the words next to each other in that order, whatever is between
 *    them. A message is searched as markdown but read without it, so the
 *    backticks in "Chrome on `Linux`" must not get in the way;
 *  - `words`: every word somewhere, as the search over all chats allows.
 */
export type SearchMode = 'literal' | 'phrase' | 'words';

/** The ways to look for a query, closest first. */
export function searchModes(query: string, anyOrder = false): SearchMode[] {
	const words = phraseWords(query);
	if (words.length === 0) return query.trim() ? ['literal'] : [];
	const plain = foldText(query).trim().split(/\s+/).join(' ') === words.join(' ');
	return [...(plain ? [] : (['literal'] as const)), 'phrase', ...(anyOrder && words.length > 1 ? (['words'] as const) : [])];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

/** Expressions a folded text must all match. */
function compile(query: string, mode: SearchMode): RegExp[] {
	if (mode === 'words') {
		return looseWords(query).map(({ word, open }) => new RegExp(`(?<![\\p{L}\\p{N}])${word}${open ? '' : '(?![\\p{L}\\p{N}])'}`, 'gu'));
	}
	const parts = mode === 'literal' ? foldText(query).trim().split(/\s+/).map(escapeRegExp) : phraseWords(query);
	if (!parts.some(Boolean)) return [];
	return [new RegExp(parts.join(mode === 'literal' ? '\\s+' : '[^\\p{L}\\p{N}]{1,12}'), 'gu')];
}

/** A test for many texts, each already folded. */
export function textMatcher(query: string, mode: SearchMode): (folded: string) => boolean {
	const expressions = compile(query, mode);
	return (folded) => expressions.length > 0 && expressions.every((expression) => folded.search(expression) !== -1);
}

export interface TextMatch {
	start: number;
	end: number;
}

export interface TextMatches {
	/** In order, never overlapping, in the offsets of the text itself. */
	matches: TextMatch[];
	/** The one to look at first, -1 for none: where the words are closest together. */
	best: number;
}

/** Where a query is in `text`. */
export function findMatches(text: string, query: string, mode: SearchMode): TextMatches {
	const expressions = compile(query, mode);

	let folded = '';
	/** Offset in `text` of each folded character; null while they are the same. */
	let origin: number[] | null = null;
	if (ASCII_ONLY.test(text)) {
		folded = text.toLowerCase();
	} else {
		origin = [];
		let offset = 0;
		for (const char of text) {
			const part = foldText(char);
			for (let i = 0; i < part.length; i++) origin.push(offset);
			folded += part;
			offset += char.length;
		}
		origin.push(offset);
	}

	const found: Array<TextMatch & { term: number }> = [];
	expressions.forEach((expression, term) => {
		const own = Array.from(folded.matchAll(expression), (match) => ({ from: match.index, to: match.index + match[0].length }));
		// A short word starts many others ("in" and "input"): where the word
		// itself is there, only that is what was meant.
		const whole = mode === 'words' ? own.filter(({ to }) => !/^[\p{L}\p{N}]/u.test(folded.slice(to, to + 2))) : [];
		for (const { from, to } of whole.length > 0 ? whole : own) {
			const start = origin ? origin[from] : from;
			const end = origin ? origin[to] : to;
			if (end > start) found.push({ start, end, term });
		}
	});
	found.sort((a, b) => a.start - b.start || b.end - a.end);

	let covered = 0;
	const kept = found.filter((match) => {
		if (match.start < covered) return false;
		covered = match.end;
		return true;
	});
	return { matches: kept.map(({ start, end }) => ({ start, end })), best: closestTogether(kept) };
}

/** Start of the shortest stretch that has every term in it. */
function closestTogether(found: Array<TextMatch & { term: number }>): number {
	const terms = new Set(found.map((match) => match.term)).size;
	const inside = new Map<number, number>();
	let best = found.length > 0 ? 0 : -1;
	let shortest = Infinity;
	let first = 0;
	found.forEach((match) => {
		inside.set(match.term, (inside.get(match.term) ?? 0) + 1);
		while (inside.size === terms) {
			const length = match.end - found[first].start;
			if (length < shortest) {
				shortest = length;
				best = first;
			}
			const { term } = found[first++];
			const left = (inside.get(term) ?? 0) - 1;
			if (left > 0) inside.set(term, left);
			else inside.delete(term);
		}
	});
	return best;
}

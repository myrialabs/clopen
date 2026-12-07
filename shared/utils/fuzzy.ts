/**
 * Lightweight fuzzy subsequence matching for the Command Palette and the
 * chat composer's `@` picker.
 *
 * Pure, local, and synchronous — no engine round-trip — so Quick Search stays
 * instant. Scoring rewards exact/prefix hits, consecutive runs, and matches at
 * word boundaries so the most relevant result floats to the top as you type.
 */

/** Characters that mark the start of a "word" for boundary bonuses. */
const WORD_BOUNDARY = /[\s\-_/.:@]/;

export interface FuzzyMatch {
	/** Higher is a better match. */
	score: number;
	/** Indices in the target string that matched, for optional highlighting. */
	positions: number[];
}

/**
 * Match `query` as a subsequence of `text` (case-insensitive). Returns `null`
 * when not every query character can be found in order. An empty query matches
 * anything with a neutral score of 0.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
	const q = query.trim().toLowerCase();
	if (!q) return { score: 0, positions: [] };
	const t = text.toLowerCase();

	// Exact-substring is the strongest signal — take it directly.
	const exactIdx = t.indexOf(q);
	if (exactIdx !== -1) {
		const boundaryBonus = exactIdx === 0 || WORD_BOUNDARY.test(t[exactIdx - 1]) ? 20 : 0;
		const positions = Array.from({ length: q.length }, (_, i) => exactIdx + i);
		return { score: 100 + boundaryBonus - exactIdx * 0.1, positions };
	}

	const positions: number[] = [];
	let score = 0;
	let ti = 0;
	let prevMatch = -2;
	for (let qi = 0; qi < q.length; qi++) {
		const ch = q[qi];
		let found = -1;
		for (; ti < t.length; ti++) {
			if (t[ti] === ch) {
				found = ti;
				break;
			}
		}
		if (found === -1) return null; // query char missing → not a subsequence
		let charScore = 1;
		if (found === prevMatch + 1) charScore += 3; // consecutive run
		if (found === 0 || WORD_BOUNDARY.test(t[found - 1])) charScore += 5; // word start
		score += charScore;
		positions.push(found);
		prevMatch = found;
		ti = found + 1;
	}
	// Slightly prefer denser matches (query fills more of the target).
	score += Math.max(0, 10 - (t.length - q.length) * 0.05);
	return { score, positions };
}

/**
 * Best fuzzy score across several candidate strings (e.g. label, description,
 * keywords). Returns 0 when none of them match, so callers can treat `> 0` as
 * "matched".
 */
export function bestFuzzyScore(query: string, texts: (string | undefined | null)[]): number {
	if (!query.trim()) return 0;
	let best = 0;
	for (const text of texts) {
		if (!text) continue;
		const m = fuzzyMatch(query, text);
		if (m && m.score > best) best = m.score;
	}
	return best;
}

/**
 * Score a multi-word search query against several candidate strings.
 *
 * The whole query as one phrase is tried first. When that misses — or matches
 * only as a weak subsequence — each word is matched on its own against every
 * candidate, so "light mode" finds a command labelled "Switch to Dark Mode"
 * with "light" among its keywords, and word order stops mattering.
 *
 * Spacing is not something people agree on either: "darkmode" finds "dark
 * mode" and "ssh client" finds "SSH Client" and "sshclient" alike, because
 * both sides are also compared with their separators removed.
 *
 * Every word must match somewhere, except words in `optionalWords`: generic
 * verbs like "open" or "show" that the user types out of habit and the target
 * may not mention. They still add to the score when they do match. Returns 0
 * when nothing matched, like {@link bestFuzzyScore}.
 */
export function searchScore(
	query: string,
	texts: (string | undefined | null)[],
	optionalWords: ReadonlySet<string> = new Set()
): number {
	const phrase = Math.max(bestFuzzyScore(query, texts), compactScore(query, texts));
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length < 2) return phrase;

	let total = 0;
	let matched = 0;
	let required = 0;
	for (const word of words) {
		const score = bestFuzzyScore(word, texts);
		const optional = optionalWords.has(word);
		if (score === 0) {
			if (optional) continue;
			return phrase;
		}
		total += score;
		matched++;
		if (!optional) required++;
	}
	// A query made only of generic verbs says nothing about what to find.
	if (required === 0) return phrase;
	// Words found apart rank just below the same words found as one phrase.
	return Math.max(phrase, (total / matched) * 0.9);
}

const SEPARATORS = /[\s\-_/.:]+/g;

/**
 * Exact-substring score with separators removed from query and candidates, so
 * the spacing of a typed word doesn't decide whether it is found. Ranks below a
 * real phrase hit (which scores 100–120), above a scattered subsequence.
 */
function compactScore(query: string, texts: (string | undefined | null)[]): number {
	const q = query.toLowerCase().replace(SEPARATORS, '');
	if (q.length < 3) return 0;
	let best = 0;
	for (const text of texts) {
		if (!text) continue;
		const idx = text.toLowerCase().replace(SEPARATORS, '').indexOf(q);
		if (idx !== -1) best = Math.max(best, (idx === 0 ? 100 : 90) - idx * 0.1);
	}
	return best;
}

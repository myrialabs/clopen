/**
 * Draws from a fixed list the way a person would rotate through it: in
 * shuffled rounds, every entry once before any comes back, and never the same
 * one twice in a row — not even where one round ends and the next begins.
 *
 * Picking at random on every draw (the old way) showed the same line twice in
 * a row now and then, and left others unseen for a long time.
 */
export function createShuffleBag<T>(items: readonly T[], random: () => number = Math.random): () => T {
	let bag: T[] = [];
	let last: T | undefined;

	return () => {
		if (bag.length === 0) {
			bag = [...items];
			for (let i = bag.length - 1; i > 0; i--) {
				const j = Math.floor(random() * (i + 1));
				[bag[i], bag[j]] = [bag[j], bag[i]];
			}
			// Draws come off the end: the new round must not open with the line
			// the previous one closed on.
			const end = bag.length - 1;
			if (end > 0 && bag[end] === last) [bag[0], bag[end]] = [bag[end], bag[0]];
		}
		last = bag.pop() as T;
		return last;
	};
}

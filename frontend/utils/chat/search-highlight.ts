/**
 * Marks search matches in rendered messages with the CSS Custom Highlight API.
 *
 * It paints over text ranges and leaves the DOM alone, so markdown, code
 * blocks and Svelte never notice. Where a browser lacks it nothing is painted;
 * the frame around the current message still shows where the match is.
 */

import { findMatches, type SearchMode } from '$shared/utils/text-search';

const ALL = 'chat-search';
const CURRENT = 'chat-search-current';

const BLOCKS = 'p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, td, th, div, button';

/** What to look for in a message. */
export interface SearchPattern {
	query: string;
	mode: SearchMode;
}

/** Where the pattern is inside an element, in reading order, and which place to show first. */
export function findTextRanges(root: Element, pattern: SearchPattern): { ranges: Range[]; best: Range | null } {
	const nodes: Array<{ node: Text; start: number }> = [];
	let text = '';
	let block: Element | null = null;
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
		// Highlighted code splits a word over several nodes; the end of a
		// paragraph does end the word.
		const own = node.parentElement?.closest(BLOCKS) ?? null;
		if (own !== block) text += '\n';
		block = own;
		nodes.push({ node, start: text.length });
		text += node.data;
	}

	const { matches, best } = findMatches(text, pattern.query, pattern.mode);
	const ranges: Range[] = [];
	let i = 0;
	for (const { start, end } of matches) {
		while (i + 1 < nodes.length && nodes[i + 1].start <= start) i++;
		let last = i;
		while (last + 1 < nodes.length && nodes[last + 1].start < end) last++;
		const from = nodes[i];
		const to = nodes[last];
		const range = document.createRange();
		range.setStart(from.node, Math.min(start - from.start, from.node.length));
		range.setEnd(to.node, Math.min(end - to.start, to.node.length));
		ranges.push(range);
	}
	return { ranges, best: ranges[best] ?? null };
}

/** Space kept between a place and the side it is scrolled towards. */
const SIDE_MARGIN = 24;

/**
 * Scroll the boxes between a place and `root` until it shows in each of them:
 * down to it, and sideways in wide code and tables. Sideways a box goes back to
 * its start whenever the place shows from there, because lines are read from
 * their beginning.
 */
export function revealInside(place: Range, root: Element): void {
	const canScroll = (overflow: string) => overflow === 'auto' || overflow === 'scroll';
	for (let box = place.startContainer.parentElement; box && box !== root; box = box.parentElement) {
		const style = getComputedStyle(box);
		// The first line of it: words that wrap would span the whole width.
		const rect = () => place.getClientRects()[0] ?? place.getBoundingClientRect();
		if (box.scrollHeight > box.clientHeight && canScroll(style.overflowY)) {
			box.scrollTop += rect().top - box.getBoundingClientRect().top - box.clientHeight * 0.3;
		}
		if (box.scrollWidth > box.clientWidth && canScroll(style.overflowX)) {
			const { left, width } = rect();
			const start = left - box.getBoundingClientRect().left - box.clientLeft + box.scrollLeft;
			const fromStart = start + width + SIDE_MARGIN <= box.clientWidth;
			// Centred, but never past the first word of something wider than the box.
			box.scrollLeft = fromStart ? 0 : start - Math.max(SIDE_MARGIN, (box.clientWidth - width) / 2);
		}
	}
}

/** Mark the pattern in these messages; the current one stands out. */
export function paintMatches(elements: Iterable<Element>, current: Element | null, pattern: SearchPattern): void {
	if (typeof Highlight === 'undefined' || !CSS.highlights) return;
	const others: Range[] = [];
	let own: Range[] = [];
	for (const element of elements) {
		const { ranges } = findTextRanges(element, pattern);
		if (element === current) own = ranges;
		else others.push(...ranges);
	}
	CSS.highlights.set(ALL, new Highlight(...others));
	CSS.highlights.set(CURRENT, new Highlight(...own));
}

export function clearMatches(): void {
	if (typeof Highlight === 'undefined' || !CSS.highlights) return;
	CSS.highlights.delete(ALL);
	CSS.highlights.delete(CURRENT);
}

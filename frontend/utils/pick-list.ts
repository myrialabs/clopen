/**
 * Pure list math behind the pill pickers and the MCP tool list: search, pick
 * one, pick everything shown.
 *
 * Unlike the sidebar's Select All (`toggleAllOf`), picks outside the visible
 * list are kept: here a search is a way to reach a few items at a time, so
 * picking its matches must not undo what was picked before it.
 */

/** Lists longer than this get a search box. */
export const SEARCH_THRESHOLD = 12;

/** Items whose text contains the query, ignoring case; all of them when it is blank. */
export function matchItems<T>(items: T[], query: string, textOf: (item: T) => string): T[] {
	const needle = query.trim().toLowerCase();
	return needle ? items.filter((item) => textOf(item).toLowerCase().includes(needle)) : items;
}

/** Pick or unpick every id in `visible`, leaving the other picks alone. */
export function setPicked(selected: string[], visible: string[], on: boolean): string[] {
	if (on) return [...new Set([...selected, ...visible])];
	const dropped = new Set(visible);
	return selected.filter((id) => !dropped.has(id));
}

/**
 * The same for a list where an empty selection means "all of them": changes
 * start from the full list, a full list is stored as empty so options added
 * later are included, and the last pick can't be removed, since removing it
 * would turn everything back on.
 */
export function setPickedAllWhenEmpty(
	selected: string[],
	visible: string[],
	on: boolean,
	all: string[]
): string[] {
	const next = setPicked(selected.length === 0 ? all : selected, visible, on);
	if (next.length === 0) return selected;
	return all.every((id) => next.includes(id)) ? [] : next;
}

/** Text of the bulk button; while searching it says how many it reaches. */
export function bulkLabel(allOn: boolean, matches: number | null, on = 'Select', off = 'Clear'): string {
	if (matches !== null) return `${allOn ? off : on} ${matches} found`;
	return allOn ? off : `${on} all`;
}

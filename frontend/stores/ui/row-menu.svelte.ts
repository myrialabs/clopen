/**
 * Row Menu Store
 *
 * A row that can be acted on — a changed file or a branch in the Git panel, a
 * table or a connection in DB Client, a cell in its data grid — carries one
 * list of actions. The row shows what fits as buttons, and the whole list
 * opens as a menu from ⋯, a right-click or a long-press. Rows are spread over
 * many components, so the menu that shows the list lives here, opened by
 * whichever row asked last, and is mounted once for the whole workspace: one
 * look, one keyboard model and one bottom sheet on a phone, everywhere.
 */

import type { IconName } from '$shared/types/ui/icons';

export type RowActionTone = 'violet' | 'emerald' | 'red' | 'blue' | 'orange' | 'amber';

export interface RowAction {
	id: string;
	label: string;
	icon: IconName;
	run: () => void;
	/** Hover colour of the row button. */
	tone?: RowActionTone;
	/**
	 * Stays on the row when the panel is narrow; the rest move behind ⋯.
	 * The one action a row exists for: Stage on a change, Switch on a branch.
	 */
	primary?: boolean;
	/** Only in the menu, never a row button: rarer actions that would crowd it. */
	menuOnly?: boolean;
	/** Red in the menu — it throws something away. */
	danger?: boolean;
	disabled?: boolean;
	/** Tooltip; defaults to the label. Carries the reason when disabled. */
	title?: string;
	/** Running now: the row button turns into a spinner and the item is disabled. */
	busy?: boolean;
	/** Icon colour that means something (a diverged push), not a hover tone. */
	iconClass?: string;
	/** Secondary text in the menu, in monospace — e.g. the line an ignore will write. */
	hint?: string;
	/**
	 * A submenu: selecting the action opens these instead of running it. Such
	 * an action belongs in the menu only (`menuOnly`); `run` is never called.
	 */
	children?: RowActionEntry[];
}

/** A menu row, or the structure around rows inside a submenu. */
export type RowActionEntry = RowAction | { separator: true } | { heading: string };

/** The action with this id, searched through every submenu. */
export function findRowAction(entries: RowActionEntry[], id: string): RowAction | null {
	for (const entry of entries) {
		if (!('id' in entry)) continue;
		if (entry.id === id) return entry;
		const nested = entry.children ? findRowAction(entry.children, id) : null;
		if (nested) return nested;
	}
	return null;
}

/**
 * Drop separators that separate nothing — at either end, or next to another —
 * and headings left with nothing under them. A row hands its whole list to
 * the menu after some of it is already showing as buttons, so the structure
 * around what was removed is left behind.
 */
export function tidyRowEntries(entries: RowActionEntry[]): RowActionEntry[] {
	const out: RowActionEntry[] = [];
	for (const entry of entries) {
		const isBreak = 'separator' in entry || 'heading' in entry;
		const last = out[out.length - 1];
		if (isBreak && (!last || 'separator' in last || 'heading' in last)) {
			// A heading replaces a dangling separator or heading before it.
			if (last && 'heading' in entry) out[out.length - 1] = entry;
			else if (!last && 'heading' in entry) out.push(entry);
			continue;
		}
		out.push(entry);
	}
	while (out.length > 0) {
		const last = out[out.length - 1];
		if ('separator' in last || 'heading' in last) out.pop();
		else break;
	}
	return out;
}

interface RowMenuState {
	actions: RowActionEntry[];
	title: string;
	x: number;
	y: number;
	isOpen: boolean;
}

export const rowMenu = $state<RowMenuState>({
	actions: [],
	title: '',
	x: 0,
	y: 0,
	isOpen: false
});

/** Which opening of the menu is on screen; closing it moves on too. */
let generation = 0;

/**
 * Open the menu at a point. Returns a function that swaps the list while this
 * menu is still the one on screen, for a row that learns more after opening.
 */
export function openRowMenu(actions: RowActionEntry[], title: string, x: number, y: number): (actions: RowActionEntry[]) => void {
	const tidy = tidyRowEntries(actions);
	if (tidy.length === 0) return () => {};
	const opened = ++generation;
	rowMenu.actions = tidy;
	rowMenu.title = title;
	rowMenu.x = x;
	rowMenu.y = y;
	rowMenu.isOpen = true;
	return (next) => {
		if (opened === generation) rowMenu.actions = tidyRowEntries(next);
	};
}

/** Where an event asks for a menu. From the keyboard it has no pointer position: use the element. */
export function menuPoint(event: MouseEvent): { x: number; y: number } {
	if (event.clientX === 0 && event.clientY === 0 && event.currentTarget instanceof HTMLElement) {
		const rect = event.currentTarget.getBoundingClientRect();
		return { x: rect.left + 24, y: rect.bottom };
	}
	return { x: event.clientX, y: event.clientY };
}

/**
 * `oncontextmenu` for a row: right-click on a desktop, long-press where the
 * browser turns it into `contextmenu`, Shift+F10 on a focused row.
 */
export function rowContextMenu(event: MouseEvent, actions: RowActionEntry[], title: string): void {
	if (actions.length === 0) return;
	event.preventDefault();
	event.stopPropagation();
	const { x, y } = menuPoint(event);
	openRowMenu(actions, title, x, y);
}

export function closeRowMenu(): void {
	generation++;
	rowMenu.isOpen = false;
	rowMenu.actions = [];
}

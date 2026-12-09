/**
 * Git Row Menu Store
 *
 * Every row in the Git panel — a changed file, a branch, a commit, a stash —
 * carries one list of actions. The row shows what fits as buttons, and the
 * whole list opens as a menu from ⋯, a right-click or a long-press. Rows are
 * spread over several components and an 8000-line panel, so the menu that
 * shows the list lives here, opened by whichever row asked last. The Files
 * panel opens the same menu for its ignore choices, so it is mounted once
 * for the whole workspace.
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

interface GitRowMenuState {
	actions: RowActionEntry[];
	title: string;
	x: number;
	y: number;
	isOpen: boolean;
}

export const gitRowMenu = $state<GitRowMenuState>({
	actions: [],
	title: '',
	x: 0,
	y: 0,
	isOpen: false
});

export function openGitRowMenu(actions: RowActionEntry[], title: string, x: number, y: number): void {
	if (actions.length === 0) return;
	gitRowMenu.actions = actions;
	gitRowMenu.title = title;
	gitRowMenu.x = x;
	gitRowMenu.y = y;
	gitRowMenu.isOpen = true;
}

/**
 * `oncontextmenu` for a row: right-click on a desktop, long-press where the
 * browser turns it into `contextmenu`, Shift+F10 on a focused row.
 */
export function rowContextMenu(event: MouseEvent, actions: RowActionEntry[], title: string): void {
	if (actions.length === 0) return;
	event.preventDefault();
	event.stopPropagation();
	// From the keyboard the event has no pointer position; open at the row.
	if (event.clientX === 0 && event.clientY === 0 && event.currentTarget instanceof HTMLElement) {
		const rect = event.currentTarget.getBoundingClientRect();
		openGitRowMenu(actions, title, rect.left + 24, rect.bottom);
		return;
	}
	openGitRowMenu(actions, title, event.clientX, event.clientY);
}

export function closeGitRowMenu(): void {
	gitRowMenu.isOpen = false;
	gitRowMenu.actions = [];
}

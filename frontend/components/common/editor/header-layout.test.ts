/**
 * When an editor header keeps one row and when its controls move under the
 * title, and what the line under the title says.
 *
 * The widths are the inner widths of real panels: a Files editor with Undo and
 * Redo (68px) and four actions — preview, word wrap, Save, Copy.
 */

import { describe, it, expect } from 'bun:test';
import { ACTION_SLOT, type HeaderAction } from './header-actions';
import { folderOf, headerLayout } from './header-layout';

function action(id: string, choices = false): HeaderAction {
	return { id, label: id, icon: 'lucide:copy', choices: choices ? [] : undefined };
}

const filesActions = [action('preview'), action('wrap'), action('save'), action('copy')];
const UNDO_REDO = 68;

function layout(width: number, overrides: Partial<Parameters<typeof headerLayout>[0]> = {}) {
	return headerLayout({ width, leadingWidth: 0, leadWidth: UNDO_REDO, actions: filesActions, hasClose: false, ...overrides });
}

describe('headerLayout', () => {
	it('waits for a measurement before showing any action', () => {
		expect(layout(0)).toEqual({ stacked: false, room: 0 });
	});

	it('keeps one row on a half-width panel, with every action on it', () => {
		for (const width of [611, 520]) {
			const result = layout(width);
			expect(result.stacked).toBe(false);
			expect(result.room).toBeGreaterThanOrEqual(filesActions.length * ACTION_SLOT);
		}
	});

	it('moves the controls under the title on a phone, where they all fit again', () => {
		const result = layout(298);
		expect(result.stacked).toBe(true);
		expect(result.room).toBeGreaterThanOrEqual(filesActions.length * ACTION_SLOT);
	});

	it('stays on one row while two actions and "⋯" still fit beside the title', () => {
		const result = layout(380);
		expect(result.stacked).toBe(false);
		expect(result.room).toBeGreaterThanOrEqual(ACTION_SLOT * 3);
		expect(result.room).toBeLessThan(filesActions.length * ACTION_SLOT);
	});

	it('leaves room for Close and a back button', () => {
		expect(layout(400).stacked).toBe(false);
		expect(layout(400, { hasClose: true, leadingWidth: 32 }).stacked).toBe(true);
	});

	it('keeps a single action beside the title as long as it fits', () => {
		const result = layout(260, { leadWidth: 0, actions: [action('save')] });
		expect(result.stacked).toBe(false);
		expect(result.room).toBeGreaterThanOrEqual(ACTION_SLOT);
	});

	it('counts a menu action at its wider size', () => {
		const actions = [action('gutter', true), action('save')];
		const tight = 160 + 8 + UNDO_REDO + 25 + ACTION_SLOT * 2;
		expect(layout(tight, { actions }).stacked).toBe(true);
		expect(layout(tight + 8, { actions }).stacked).toBe(false);
	});

	it('stacks change controls that leave no room for the title, even with no actions', () => {
		expect(layout(200, { actions: [] })).toEqual({ stacked: true, room: 0 });
		expect(layout(400, { actions: [] })).toEqual({ stacked: false, room: 0 });
	});

	it('has nothing to arrange when there are no controls at all', () => {
		expect(layout(120, { leadWidth: 0, actions: [] })).toEqual({ stacked: false, room: 0 });
	});

	it('always leaves the "⋯" button a slot when stacked', () => {
		expect(layout(60, { leadWidth: 200 }).room).toBe(ACTION_SLOT);
	});
});

describe('folderOf', () => {
	it('drops the file name', () => {
		expect(folderOf('frontend/components/App.svelte')).toBe('frontend/components');
	});

	it('is empty for a file at the root', () => {
		expect(folderOf('README.md')).toBe('');
	});

	it('keeps the leading slash of an absolute path', () => {
		expect(folderOf('/swapfile')).toBe('/');
		expect(folderOf('/etc/hosts')).toBe('/etc');
		expect(folderOf('/var/www/index.html')).toBe('/var/www');
	});

	it('reads Windows separators', () => {
		expect(folderOf('src\\lib\\index.ts')).toBe('src\\lib');
	});

	it('treats a folder path with a trailing slash as the folder itself', () => {
		expect(folderOf('src/components/')).toBe('src');
	});
});

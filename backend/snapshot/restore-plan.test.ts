/**
 * What a restore does without asking, and what it asks about.
 *
 * The AI's own changes go back silently. Anything else that changed since —
 * by the user, a script or another chat — is listed, unticked, except a
 * deleted file git cannot bring back.
 */

import { describe, it, expect } from 'bun:test';
import { planRestore, previewOf, isChosen, type RestorePlanInput } from './restore-plan';

function input(overrides: Partial<RestorePlanInput>): RestorePlanInput {
	return {
		aiTarget: new Map(),
		aiContents: new Map(),
		outsideTarget: new Map(),
		touchedOutside: new Set(),
		otherChat: new Set(),
		current: new Map(),
		tracked: new Set(),
		...overrides
	};
}

describe('planRestore', () => {
	it('undoes the AI\'s change without asking', () => {
		const plan = planRestore(input({
			aiTarget: new Map([['a.ts', 'old']]),
			aiContents: new Map([['a.ts', new Set(['old', 'ai'])]]),
			current: new Map([['a.ts', 'ai']])
		}));
		expect([...plan.apply]).toEqual([['a.ts', 'old']]);
		expect(plan.items).toEqual([]);
	});

	it('ticks a deleted file git cannot bring back, and not one git has', () => {
		const plan = planRestore(input({
			outsideTarget: new Map([['.env', 'env'], ['src/old.ts', 'old']]),
			current: new Map([['.env', ''], ['src/old.ts', '']]),
			tracked: new Set(['src/old.ts'])
		}));
		expect(plan.apply.size).toBe(0);
		expect(plan.items.map(({ path, change, group, inGit, checked }) => ({ path, change, group, inGit, checked }))).toEqual([
			{ path: '.env', change: 'deleted', group: 'deleted', inGit: false, checked: true },
			{ path: 'src/old.ts', change: 'deleted', group: 'deleted', inGit: true, checked: false }
		]);
	});

	it('lists the user\'s edits and new files unticked', () => {
		const plan = planRestore(input({
			outsideTarget: new Map([['notes.md', 'v1'], ['new.ts', '']]),
			current: new Map([['notes.md', 'v2'], ['new.ts', 'n']])
		}));
		expect(plan.items.map((item) => [item.path, item.group, item.checked])).toEqual([
			['new.ts', 'added', false],
			['notes.md', 'edited', false]
		]);
	});

	it('asks about an AI file the user edited since, instead of overwriting it', () => {
		const plan = planRestore(input({
			aiTarget: new Map([['a.ts', 'old']]),
			aiContents: new Map([['a.ts', new Set(['old', 'ai'])]]),
			current: new Map([['a.ts', 'hand-edited']])
		}));
		expect(plan.apply.size).toBe(0);
		expect(plan.items.map((item) => [item.path, item.group, item.checked])).toEqual([['a.ts', 'edited', false]]);
	});

	it('asks about an AI file the user deleted, even back to content the AI once wrote', () => {
		const plan = planRestore(input({
			aiTarget: new Map([['gen.ts', 'ai']]),
			aiContents: new Map([['gen.ts', new Set(['', 'ai'])]]),
			touchedOutside: new Set(['gen.ts']),
			current: new Map([['gen.ts', '']])
		}));
		expect(plan.items.map((item) => [item.path, item.change, item.checked])).toEqual([['gen.ts', 'deleted', true]]);
	});

	it('puts another chat\'s work in its own group, unticked', () => {
		const plan = planRestore(input({
			aiTarget: new Map([['shared.ts', 'old']]),
			aiContents: new Map([['shared.ts', new Set(['old', 'ai'])]]),
			outsideTarget: new Map([['gone.ts', 'g']]),
			otherChat: new Set(['shared.ts', 'gone.ts']),
			current: new Map([['shared.ts', 'ai'], ['gone.ts', '']])
		}));
		expect(plan.apply.size).toBe(0);
		expect(plan.items.map((item) => [item.path, item.group, item.checked])).toEqual([
			['gone.ts', 'other-chat', false],
			['shared.ts', 'other-chat', false]
		]);
	});

	it('leaves alone a file already as it was, or one it could not read', () => {
		const plan = planRestore(input({
			outsideTarget: new Map([['same.ts', 'x'], ['locked.ts', 'y']]),
			current: new Map([['same.ts', 'x']])
		}));
		expect(plan.items).toEqual([]);
	});
});

describe('choices', () => {
	const items = planRestore(input({
		outsideTarget: new Map([['.env', 'env'], ['a.ts', 'v1']]),
		current: new Map([['.env', ''], ['a.ts', 'v2']])
	})).items;
	const [env, edited] = items;

	it('takes the defaults without a choice', () => {
		expect(isChosen(env, undefined, null)).toBe(true);
		expect(isChosen(edited, undefined, null)).toBe(false);
	});

	it('takes exactly the ticked paths', () => {
		const chosen = new Set(['a.ts']);
		expect(isChosen(env, { paths: ['a.ts'] }, chosen)).toBe(false);
		expect(isChosen(edited, { paths: ['a.ts'] }, chosen)).toBe(true);
	});

	it('takes whole groups, defaults for the rest', () => {
		expect(isChosen(env, { groups: { edited: true } }, null)).toBe(true);
		expect(isChosen(edited, { groups: { edited: true } }, null)).toBe(true);
		expect(isChosen(env, { groups: { deleted: false } }, null)).toBe(false);
	});

	it('counts each group for the dialog', () => {
		const preview = previewOf(items);
		expect(preview.counts.deleted).toEqual({ total: 1, checked: 1 });
		expect(preview.counts.edited).toEqual({ total: 1, checked: 0 });
		expect(preview.tooMany).toBe(false);
	});
});

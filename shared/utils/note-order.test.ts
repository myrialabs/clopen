import { describe, expect, it } from 'bun:test';
import { compareNotes, dropTarget, insertBefore, planMove, type NoteMove, type OrderedNote } from './note-order';

const note = (id: string, position: number, over: Partial<OrderedNote> = {}): OrderedNote => ({
	id, position, collection_id: 'a', status: null, column_id: null, pinned: 0, updated_at: '2026-01-01', ...over
});
const task = (id: string, position: number, column_id: string, over: Partial<OrderedNote> = {}) =>
	note(id, position, { column_id, status: kindOf(column_id), ...over });
const COLUMNS = {
	project: [{ id: 'todo', kind: 'todo' as const }, { id: 'review', kind: 'doing' as const }, { id: 'done', kind: 'done' as const }],
	global: [{ id: 'g-todo', kind: 'todo' as const }, { id: 'g-done', kind: 'done' as const }]
};
const kindOf = (id: string) => [...COLUMNS.project, ...COLUMNS.global].find((c) => c.id === id)!.kind;
const boards = {
	scopeOf: (id: string) => (id.startsWith('g') ? 'global' : 'project'),
	columnsOf: (scope: string) => COLUMNS[scope as keyof typeof COLUMNS]
};

/** The notes after a move, listed the way the page would. */
function after(notes: OrderedNote[], move: NoteMove, keep: (n: OrderedNote) => boolean): string[] {
	const plan = planMove(notes, move, boards);
	return notes.map((n) => ({ ...n, ...plan.get(n.id) })).filter(keep).sort(compareNotes).map((n) => n.id);
}

describe('planMove', () => {
	const notes = [note('1', 0), note('2', 1), note('3', 2), note('b1', 0, { collection_id: 'b' })];

	it('reorders within a list', () => {
		expect(after(notes, { ids: ['3'], beforeId: '1' }, (n) => n.collection_id === 'a')).toEqual(['3', '1', '2']);
		expect(after(notes, { ids: ['1'], beforeId: null }, (n) => n.collection_id === 'a')).toEqual(['2', '3', '1']);
	});

	it('moves several to another collection, on top and in the order given', () => {
		expect(after(notes, { ids: ['1', '3'], collectionId: 'b' }, (n) => n.collection_id === 'b')).toEqual(['1', '3', 'b1']);
	});

	it('leaves a note where it is when it is moved to the list it is in', () => {
		expect(planMove(notes, { ids: ['2'], collectionId: 'a' }, boards).size).toBe(0);
	});

	it('shares a column between the collections of a board', () => {
		const tasks = [task('t1', 0, 'todo'), task('t2', 1, 'todo', { collection_id: 'b' }), note('n', 0)];
		const plan = planMove(tasks, { ids: ['n'], columnId: 'todo', beforeId: 't2' }, boards);
		expect(plan.get('n')).toEqual({ collection_id: 'a', status: 'todo', column_id: 'todo', position: 1 });
		expect(plan.get('t2')?.position).toBe(2);
	});

	it('gives a task the status of the column it lands in', () => {
		expect(planMove([task('t', 0, 'todo')], { ids: ['t'], columnId: 'review' }, boards).get('t')).toMatchObject({ column_id: 'review', status: 'doing' });
	});

	it('finds the closest column on another board, and starts over where nothing is in between', () => {
		const tasks = [task('t1', 0, 'done'), task('t2', 0, 'review'), task('g1', 0, 'g-done', { collection_id: 'g' })];
		const plan = planMove(tasks, { ids: ['t1', 't2'], collectionId: 'g' }, boards);
		expect(plan.get('t1')).toEqual({ collection_id: 'g', column_id: 'g-done', status: 'done', position: 0 });
		expect(plan.get('t2')).toEqual({ collection_id: 'g', column_id: 'g-todo', status: 'todo', position: 0 });
		expect(plan.get('g1')?.position).toBe(1);
	});

	it('keeps a task in place on the board when only its collection changes', () => {
		const tasks = [task('t1', 0, 'review'), task('t2', 1, 'review')];
		expect([...planMove(tasks, { ids: ['t2'], collectionId: 'b' }, boards)]).toEqual([
			['t2', { collection_id: 'b', status: 'doing', column_id: 'review', position: 1 }]
		]);
	});

	it('returns tasks to their own collections as notes', () => {
		const tasks = [task('t1', 5, 'done'), task('t2', 6, 'done', { collection_id: 'b' }), note('n', 0)];
		const plan = planMove(tasks, { ids: ['t1', 't2'], columnId: null }, boards);
		expect(plan.get('t1')).toEqual({ collection_id: 'a', status: null, column_id: null, position: 0 });
		expect(plan.get('t2')).toEqual({ collection_id: 'b', status: null, column_id: null, position: 0 });
		expect(plan.get('n')?.position).toBe(1);
	});
});

describe('dropping', () => {
	it('lands beside the item, skipping what is being dragged', () => {
		const list = ['1', '2', '3', '4'];
		expect(dropTarget(list, '2', false, ['4'])).toBe('2');
		expect(dropTarget(list, '2', true, ['3'])).toBe('4');
		expect(dropTarget(list, '4', true, ['1'])).toBeNull();
		expect(dropTarget(list, '2', false, ['2'])).toBe('3');
	});

	it('falls back to the end when the item in front is gone', () => {
		expect(insertBefore(['1', '2'], ['3'], 'gone')).toEqual(['1', '2', '3']);
	});
});

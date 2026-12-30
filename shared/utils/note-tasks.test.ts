import { describe, expect, it } from 'bun:test';
import { closestColumn, columnChangeProblem, daysUntil, dueLabel, isClosed, localDay } from './note-tasks';

describe('due dates', () => {
	it('names the days around today and dates the rest', () => {
		const today = '2026-12-31';
		expect(dueLabel('2026-12-31', today)).toBe('Today');
		expect(dueLabel('2027-01-01', today)).toBe('Tomorrow');
		expect(dueLabel('2026-12-30', today)).toBe('Yesterday');
		expect(dueLabel('2026-12-12', today)).toBe('Dec 12');
		expect(dueLabel('2027-02-03', today)).toBe('Feb 3, 2027');
		expect(daysUntil('2026-12-25', today)).toBe(-6);
	});

	it('takes the local day, not the UTC one', () => {
		expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
		expect(localDay(new Date(2026, 0, 5, 0, 1))).toBe('2026-01-05');
	});
});

describe('board columns', () => {
	const columns = [{ id: 'a', kind: 'todo' as const }, { id: 'b', kind: 'doing' as const }, { id: 'c', kind: 'done' as const }];

	it('keeps somewhere to start and somewhere to finish', () => {
		expect(columnChangeProblem(columns, 'a', null)).toContain('not started');
		expect(columnChangeProblem(columns, 'c', 'doing')).toContain('finished');
		expect(columnChangeProblem(columns, 'c', 'done')).toBeNull();
		expect(columnChangeProblem(columns, 'b', null)).toBeNull();
		expect(columnChangeProblem([...columns, { id: 'd', kind: 'done' }], 'c', null)).toBeNull();
	});

	it('never closes open work, nor reopens closed work, for want of a column', () => {
		expect(closestColumn(columns, 'review')?.id).toBe('b');
		expect(closestColumn(columns, 'waiting')?.id).toBe('b');
		expect(closestColumn([columns[2], columns[0]], 'waiting')?.id).toBe('a');
		expect(closestColumn(columns, 'cancelled')?.id).toBe('c');
		expect(isClosed('cancelled') && isClosed('done') && !isClosed('review') && !isClosed(null)).toBe(true);
	});

	it('treats work under way as not started where there is no column for it', () => {
		expect(closestColumn([columns[0], columns[2]], 'doing')?.id).toBe('a');
	});
});

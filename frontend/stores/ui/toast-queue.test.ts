import { describe, expect, test } from 'bun:test';
import { timeOnScreen, toastDuration, visibleToasts } from './toast-queue';

describe('toastDuration', () => {
	test('a single line is brief, an error is not', () => {
		expect(toastDuration({ type: 'success', title: 'Link copied' })).toBe(2000);
		expect(toastDuration({ type: 'error', title: 'Could not push' })).toBe(9000);
	});

	test('a long message stays long enough to read, up to a limit', () => {
		const message = 'word '.repeat(30);
		expect(toastDuration({ type: 'success', title: 'Done', message })).toBeGreaterThan(9000);
		expect(toastDuration({ type: 'success', title: 'Done', message: message.repeat(20) })).toBe(15000);
	});

	test('a caller can ask for longer or for good, but not for too short', () => {
		expect(toastDuration({ type: 'error', title: 'Could not save', message: 'No', duration: 3000 })).toBe(9000);
		expect(toastDuration({ type: 'warning', title: 'New sign-in', message: 'Now', duration: 20000 })).toBe(20000);
		expect(toastDuration({ type: 'success', title: 'Restored', message: 'Now', duration: 0 })).toBe(0);
	});
});

describe('visibleToasts', () => {
	const toast = (id: string, duration = 4000) => ({ id, duration });
	const ids = (list: { id: string }[]) => list.map((entry) => entry.id).join('');

	test('the oldest are shown and the others wait', () => {
		expect(ids(visibleToasts([toast('a'), toast('b'), toast('c'), toast('d')], 3))).toBe('abc');
	});

	test('one that stays steps aside, and comes back', () => {
		expect(ids(visibleToasts([toast('s', 0), toast('a')], 1))).toBe('a');
		expect(ids(visibleToasts([toast('s', 0)], 1))).toBe('s');
		expect(ids(visibleToasts([toast('s', 0), toast('a')], 3))).toBe('sa');
	});
});

test('a waiting toast shortens the ones on screen, an error less so', () => {
	expect(timeOnScreen({ type: 'error', duration: 9000 }, false)).toBe(9000);
	expect(timeOnScreen({ type: 'error', duration: 9000 }, true)).toBe(5000);
	expect(timeOnScreen({ type: 'success', duration: 4000 }, true)).toBe(2500);
});

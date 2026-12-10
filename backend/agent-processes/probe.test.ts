import { describe, expect, test } from 'bun:test';
import { parsePsRows, parseUtcStart } from './probe';

describe('process probe parsing', () => {
	test('lstart is read as UTC, whatever this process\'s time zone', () => {
		expect(parseUtcStart(['Wed', 'Dec', '9', '13:05:38', '2026'])).toBe(Date.UTC(2026, 11, 9, 13, 5, 38));
		expect(parseUtcStart(['mer.', 'déc.', '9', '13:05:38', '2026'])).toBeNull();
	});

	test('ps rows', () => {
		const rows = parsePsRows(' 46673     1 Wed Dec  9 13:05:38 2026 sleep 96\n   12    1 Wed Dec  9 01:00:00 2026 /usr/sbin/syslogd -x\nbad row\n');
		expect(rows).toEqual([
			{ pid: 46673, parentPid: 1, startedAt: Date.UTC(2026, 11, 9, 13, 5, 38), command: 'sleep 96' },
			{ pid: 12, parentPid: 1, startedAt: Date.UTC(2026, 11, 9, 1, 0, 0), command: '/usr/sbin/syslogd -x' }
		]);
	});
});

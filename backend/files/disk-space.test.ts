import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DISK_RESERVE_BYTES, ensureDiskSpace, freeBytesAt, writableBytesAt } from './disk-space';

describe('disk space guard', () => {
	test('measures a path that does not exist yet by its nearest folder', () => {
		const free = freeBytesAt(join(tmpdir(), 'not', 'there', 'yet.bin'));
		expect(free).toBeGreaterThan(0);
		expect(writableBytesAt(tmpdir())).toBe(Math.max(0, free! - DISK_RESERVE_BYTES));
	});

	test('accepts any size the disk has room for, with no fixed cap', () => {
		const writable = writableBytesAt(tmpdir())!;
		expect(() => ensureDiskSpace(tmpdir(), Math.min(writable, 2 * 1024 ** 3))).not.toThrow();
	});

	test('refuses a write that would eat into the reserve', () => {
		const writable = writableBytesAt(tmpdir())!;
		expect(() => ensureDiskSpace(tmpdir(), writable + 1)).toThrow(/Not enough disk space/);
	});

	test('refuses a negative size', () => {
		expect(() => ensureDiskSpace(tmpdir(), -1)).toThrow(/Invalid file size/);
	});
});

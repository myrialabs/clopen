/**
 * Sizes measured the way `du` measures them: blocks on disk, a hard-linked file
 * once. Written to a temporary folder that is removed afterwards.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { closeSync, linkSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diskFreedBy, measurePath } from './fs-size';
import { diskLevel, CRITICAL_DISK_BYTES, LOW_DISK_BYTES } from './disk-watch';

const GB = 1024 ** 3;
let root: string;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), 'clopen-fs-size-'));
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('measurePath', () => {
	it.skipIf(process.platform === 'win32')('counts the blocks of a sparse file, not the length it claims', async () => {
		const dir = join(root, 'sparse');
		mkdirSync(dir);
		const file = join(dir, 'cache.data');
		// One byte written 512 MB in: the file claims 512 MB and occupies a block.
		const fd = openSync(file, 'w');
		writeSync(fd, Buffer.from([1]), 0, 1, 512 * 1024 * 1024);
		closeSync(fd);
		const { bytes } = await measurePath(dir);
		expect(bytes).toBeLessThan(16 * 1024 * 1024);
	});

	it.skipIf(process.platform === 'win32')('counts a hard-linked file once', async () => {
		const dir = join(root, 'links');
		mkdirSync(dir);
		const payload = Buffer.alloc(1024 * 1024, 7);
		writeFileSync(join(dir, 'a.bin'), payload);
		const single = (await measurePath(dir)).bytes;
		linkSync(join(dir, 'a.bin'), join(dir, 'b.bin'));
		linkSync(join(dir, 'a.bin'), join(dir, 'c.bin'));
		const linked = (await measurePath(dir)).bytes;
		// The directory entry grows a little; the megabyte is not counted three times.
		expect(linked).toBeLessThan(single + 64 * 1024);
	});
});

describe('diskFreedBy', () => {
	it('never reports more than what was deleted measured', async () => {
		const file = join(root, 'freed.bin');
		writeFileSync(file, Buffer.alloc(2 * 1024 * 1024, 1));
		const upTo = (await measurePath(file)).bytes;
		const { freedBytes } = await diskFreedBy(root, upTo, async () => rmSync(file));
		expect(freedBytes).toBeGreaterThanOrEqual(0);
		expect(freedBytes).toBeLessThanOrEqual(upTo);
	});

	it('reports nothing for a run that deleted nothing', async () => {
		const { freedBytes } = await diskFreedBy(root, 10 * 1024 * 1024, async () => {});
		expect(freedBytes).toBeLessThan(1024 * 1024);
	});
});

describe('diskLevel', () => {
	it('is critical below the critical floor on any disk', () => {
		expect(diskLevel(CRITICAL_DISK_BYTES - 1, 4000 * GB)).toBe('critical');
		expect(diskLevel(CRITICAL_DISK_BYTES - 1, 8 * GB)).toBe('critical');
	});

	it('is low below the low floor only when that is a small share of the disk', () => {
		expect(diskLevel(LOW_DISK_BYTES - GB, 500 * GB)).toBe('low');
		expect(diskLevel(LOW_DISK_BYTES - GB, 20 * GB)).toBe('ok');
	});

	it('is ok with room to spare', () => {
		expect(diskLevel(50 * GB, 500 * GB)).toBe('ok');
	});
});

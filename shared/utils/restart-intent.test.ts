import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearRestartIntent, readRestartIntent, writeRestartIntent } from './restart-intent';

const dir = mkdtempSync(join(tmpdir(), 'clopen-restart-intent-'));
const file = join(dir, 'restart-intent.json');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('restart intent', () => {
	test('is read by the child of the supervisor it names, until the server is listening', () => {
		writeRestartIntent(dir, 9142, 4242);
		expect(readRestartIntent(dir, 4242)?.port).toBe(9142);
		// A successor that failed to start is retried, and must find it again.
		expect(readRestartIntent(dir, 4242)?.port).toBe(9142);
		clearRestartIntent(dir, 4242);
		expect(readRestartIntent(dir, 4242)).toBeNull();
		expect(existsSync(file)).toBe(false);
	});

	test('is not cleared by a server another supervisor started', () => {
		writeRestartIntent(dir, 9142, 4242);
		// A second instance on the same data directory finishing its own start.
		clearRestartIntent(dir, 5555);
		expect(readRestartIntent(dir, 4242)?.port).toBe(9142);
		clearRestartIntent(dir, 4242);
		expect(existsSync(file)).toBe(false);
	});

	test('is ignored, and kept, by a process another supervisor started', () => {
		writeRestartIntent(dir, 9142, 4242);
		// `clopen --port 9300` right after, or a second instance on this data dir.
		expect(readRestartIntent(dir, 5555)).toBeNull();
		expect(readRestartIntent(dir, 0)).toBeNull();
		expect(existsSync(file)).toBe(true);
		expect(readRestartIntent(dir, 4242)?.port).toBe(9142);
		clearRestartIntent(dir, 4242);
	});

	test('a stale intent is ignored and removed', () => {
		writeRestartIntent(dir, 9141, 4242);
		expect(readRestartIntent(dir, 4242, Date.now() + 120_000)).toBeNull();
		expect(existsSync(file)).toBe(false);
	});

	test('a corrupt or old-format intent is ignored and removed', () => {
		writeFileSync(file, '{nope');
		expect(readRestartIntent(dir, 4242)).toBeNull();
		expect(existsSync(file)).toBe(false);

		writeFileSync(file, JSON.stringify({ port: 9141, at: Date.now() }));
		expect(readRestartIntent(dir, 4242)).toBeNull();
		expect(existsSync(file)).toBe(false);
	});
});

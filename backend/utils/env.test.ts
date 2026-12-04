import { afterEach, describe, expect, test } from 'bun:test';
import { buildPtyEnv } from '@myrialabs/ptykit/core';

import { FILTERED_NAMES, getCleanSpawnEnv, isTestRun, SERVER_ENV, TEST_DATA_DIR } from './env';

const touched = new Map<string, string | undefined>();

function setEnv(key: string, value: string): void {
	if (!touched.has(key)) touched.set(key, process.env[key]);
	process.env[key] = value;
}

afterEach(() => {
	for (const [key, value] of touched) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	touched.clear();
});

describe('getCleanSpawnEnv', () => {
	test("drops the server's own variables so a nested clopen picks its own port and host", () => {
		setEnv('CLOPEN_HOST', '0.0.0.0');
		setEnv('CLOPEN_PORT', '9200');
		setEnv('CLOPEN_DEBUG', 'true');
		setEnv('CLOPEN_LAUNCHER_FINGERPRINT', 'abc123');
		setEnv('CLOPEN_LAUNCHER_PID', '4242');
		setEnv('CLOPEN_LAUNCHER_GENERATION', '1');

		const env = getCleanSpawnEnv();
		expect(env.CLOPEN_HOST).toBeUndefined();
		expect(env.CLOPEN_PORT).toBeUndefined();
		expect(env.CLOPEN_DEBUG).toBeUndefined();
		expect(env.CLOPEN_LAUNCHER_FINGERPRINT).toBeUndefined();
		expect(env.CLOPEN_LAUNCHER_PID).toBeUndefined();
		expect(env.CLOPEN_LAUNCHER_GENERATION).toBeUndefined();
	});

	test('a terminal drops the same variables through PtyKit', () => {
		setEnv('CLOPEN_PORT', '9141');
		setEnv('NODE_ENV', 'production');

		const env = buildPtyEnv({ sanitize: true, exclude: [...FILTERED_NAMES] }, { cols: 80, rows: 24 });
		expect(env.CLOPEN_PORT).toBeUndefined();
		expect(env.NODE_ENV).toBeUndefined();
	});

	test('drops runtime pollution', () => {
		setEnv('npm_config_user_agent', 'bun/1.3');
		setEnv('VITE_SOMETHING', '1');

		const env = getCleanSpawnEnv();
		expect(env.npm_config_user_agent).toBeUndefined();
		expect(env.VITE_SOMETHING).toBeUndefined();
		expect(env.NODE_ENV).toBeUndefined();
	});

	test("keeps the user's own variables", () => {
		setEnv('MY_TOKEN', 'abc');
		setEnv('CLOPEN_DATA_DIR', '/srv/clopen');

		const env = getCleanSpawnEnv();
		expect(env.MY_TOKEN).toBe('abc');
		expect(env.CLOPEN_DATA_DIR).toBe('/srv/clopen');
	});

	test('removes node_modules entries from PATH', () => {
		const sep = process.platform === 'win32' ? ';' : ':';
		const pathKey = process.platform === 'win32' && process.env.Path !== undefined ? 'Path' : 'PATH';
		setEnv(pathKey, ['/usr/bin', '/app/node_modules/.bin', '/bin'].join(sep));

		expect(getCleanSpawnEnv()[pathKey]).toBe(['/usr/bin', '/bin'].join(sep));
	});
});

describe('test-run data directory', () => {
	test('a test run always lands in the test directory', () => {
		// The preload pins it, but resolveDataDir() must not depend on that: a
		// suite started outside the repo root runs without bunfig.toml.
		expect(SERVER_ENV.DATA_DIR).toBe(TEST_DATA_DIR);
		expect(process.env.NODE_ENV).toBe('test');
		expect(process.env.CLOPEN_DATA_DIR).toBe(TEST_DATA_DIR);
	});

	test('recognises a test run by its entry point, whatever NODE_ENV says', () => {
		expect(isTestRun('/repo/backend/utils/env.test.ts')).toBe(true);
		expect(isTestRun('/repo/frontend/lib/foo.spec.js')).toBe(true);
		expect(isTestRun('/repo/backend/foo_test.mts')).toBe(true);
		expect(isTestRun('C:\\repo\\backend\\foo.test.tsx')).toBe(true);
	});

	test('never mistakes a server entry point for a test run', () => {
		expect(isTestRun('/repo/scripts/start.ts')).toBe(false);
		expect(isTestRun('/repo/backend/index.ts')).toBe(false);
		expect(isTestRun('/home/me/.bun/bin/clopen')).toBe(false);
		expect(isTestRun('/repo/backend/testing/latest.ts')).toBe(false);
		expect(isTestRun('/repo/dist/clopen.js')).toBe(false);
	});
});

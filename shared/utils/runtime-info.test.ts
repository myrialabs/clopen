import { describe, expect, test, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearRuntimeInfo, findRunningServer, probeHosts, readRuntimeInfo, writeRuntimeInfo, type RuntimeInfo } from './runtime-info';

const dir = mkdtempSync(join(tmpdir(), 'clopen-runtime-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const info = (overrides: Partial<RuntimeInfo> = {}): RuntimeInfo => ({
	pid: process.pid,
	supervisorPid: null,
	port: 1,
	host: 'localhost',
	version: '1.0.0',
	localUrl: 'http://localhost:1',
	publicUrl: null,
	installMethod: 'global',
	launcherFingerprint: null,
	startedAt: new Date().toISOString(),
	...overrides
});

describe('server.json', () => {
	test('round-trips, and only its own process removes it', () => {
		const data = join(dir, 'a');
		writeRuntimeInfo(data, info({ pid: 999_999 }));
		expect(readRuntimeInfo(data)?.pid).toBe(999_999);
		clearRuntimeInfo(data); // not ours
		expect(readRuntimeInfo(data)).not.toBeNull();
		clearRuntimeInfo(data, 999_999);
		expect(readRuntimeInfo(data)).toBeNull();
	});

	test('a file left by a process that is gone is not a running server', async () => {
		const data = join(dir, 'b');
		writeRuntimeInfo(data, info({ pid: 2 ** 22 + 11 }));
		expect(await findRunningServer(data)).toBeNull();
	});

	test('a live pid whose port does not answer is not a running server (the pid was reused)', async () => {
		const data = join(dir, 'c');
		const sleeper = Bun.spawn(['sleep', '30']);
		writeRuntimeInfo(data, info({ pid: sleeper.pid, port: 1 }));
		expect(await findRunningServer(data, 500)).toBeNull();
		sleeper.kill();
	});

	test('a live pid answering /api/health is the running server', async () => {
		const data = join(dir, 'd');
		const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ status: 'ok' }) });
		const sleeper = Bun.spawn(['sleep', '30']);
		writeRuntimeInfo(data, info({ pid: sleeper.pid, port: server.port }));
		expect((await findRunningServer(data))?.port).toBe(server.port);
		sleeper.kill();
		server.stop(true);
	});

	test('probes wildcard and loopback hosts on both loopback addresses, others where they listen', () => {
		for (const host of ['localhost', '0.0.0.0', '::', '127.0.0.1', '', undefined]) expect(probeHosts(host)).toEqual(['127.0.0.1', '[::1]']);
		expect(probeHosts('192.168.1.5')).toEqual(['192.168.1.5']);
		expect(probeHosts('fd00::5')).toEqual(['[fd00::5]']);
	});

	test('finds a server that listens on [::1] only (macOS localhost)', async () => {
		const data = join(dir, 'e');
		const server = Bun.serve({ port: 0, hostname: '::1', fetch: () => Response.json({ status: 'ok' }) });
		const sleeper = Bun.spawn(['sleep', '30']);
		writeRuntimeInfo(data, info({ pid: sleeper.pid, port: server.port }));
		expect((await findRunningServer(data))?.port).toBe(server.port);
		sleeper.kill();
		server.stop(true);
	});
});

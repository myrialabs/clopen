import { afterAll, afterEach, describe, expect, mock, spyOn, test } from 'bun:test';

const inspection = {
	devices: [{ serial: 'emulator-test', model: 'Test device', emulator: true, status: 'device' }],
	adb: { path: '/synthetic/adb' }
};
mock.module('./service', () => ({ inspectMobileDev: async () => inspection }));
const { startLogcat, stopLogcat, stopConnectionLogcats, getLogcatStatus } = await import('./logcat');

const children: Array<{ kill: ReturnType<typeof mock>; exited: Promise<number> }> = [];
const spawn = spyOn(Bun, 'spawn').mockImplementation(() => {
	const stdout = new TransformStream<Uint8Array, Uint8Array>();
	const stderr = new TransformStream<Uint8Array, Uint8Array>();
	let exit: (code: number) => void;
	const exited = new Promise<number>((resolve) => {
		exit = resolve;
	});
	const kill = mock(() => {
		void stdout.writable.close();
		void stderr.writable.close();
		exit(0);
	});
	const child = { stdout: stdout.readable, stderr: stderr.readable, exited, kill };
	children.push(child);
	return child as unknown as ReturnType<typeof Bun.spawn>;
});

afterEach(async () => {
	stopConnectionLogcats('logcat-owner');
	await Promise.all(children.map((child) => child.exited));
	await new Promise((resolve) => setTimeout(resolve, 0));
	children.length = 0;
});

describe('Logcat connection lifecycle', () => {
	test('disconnect cleanup stops the process and permits the owner to start again', async () => {
		const first = await startLogcat('emulator-test', 'logcat-owner', 'logcat-user');
		stopConnectionLogcats('another-connection');
		expect(children[0].kill).not.toHaveBeenCalled();
		stopConnectionLogcats('logcat-owner');
		expect(children[0].kill).toHaveBeenCalledTimes(1);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(getLogcatStatus(first.sessionId, 'reconnected', 'logcat-user', 0).status).toBe('stopped');
		const second = await startLogcat('emulator-test', 'logcat-owner', 'logcat-user');
		expect(second.sessionId).not.toBe(first.sessionId);
	});

	test('serializes concurrent starts for the same owner', async () => {
		const first = startLogcat('emulator-test', 'logcat-owner', 'logcat-user');
		await expect(startLogcat('emulator-test', 'another-connection', 'logcat-user')).rejects.toThrow('already starting');
		const started = await first;
		expect(() => stopLogcat(started.sessionId, 'stranger', 'another-user')).toThrow('not found');
		expect(getLogcatStatus(started.sessionId, 'logcat-owner', 'logcat-user', 0).status).toBe('running');
	});
});

afterAll(() => spawn.mockRestore());

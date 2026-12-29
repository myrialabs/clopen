import { afterEach, describe, expect, test } from 'bun:test';
import { compileModule } from 'svelte/compiler';
import { readFileSync } from 'node:fs';

// Compile the actual rune module; transport and workspace state stay in memory.
async function controller(http: (action: string, data: unknown) => Promise<unknown>) {
	const state = {
		flutterRunSessionId: null as string | null,
		flutterRunAction: null as string | null,
		flutterRunStatus: null as string | null,
		flutterRunDockOpen: false,
		flutterRunOutputOpen: false
	};
	const key = `__clopenFlutterRunTest_${crypto.randomUUID().replaceAll('-', '')}`;
	Object.assign(globalThis, { [key]: { http, state } });
	const moduleUrl = (source: string) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
	const transport = moduleUrl(
		`export default {http:globalThis.${key}.http}; export const onWsReconnect=()=>()=>{}; export const onWsStatus=()=>()=>{};`
	);
	const workspace = moduleUrl(`export const mobileDevState=globalThis.${key}.state;`);
	const source = new Bun.Transpiler({ loader: 'ts' }).transformSync(
		readFileSync(new URL('./flutter-run.svelte.ts', import.meta.url), 'utf8')
	);
	let code = compileModule(source, { filename: 'flutter-run.svelte.ts', generate: 'client', dev: false }).js.code;
	for (const [name, url] of [
		['svelte/internal/client', import.meta.resolve('svelte/internal/client')],
		['$frontend/utils/ws', transport],
		['./mobile-dev.svelte', workspace],
		['$frontend/utils/mobile-dev-output', import.meta.resolve('../../utils/mobile-dev-output')]
	])
		code = code.replaceAll(`'${name}'`, JSON.stringify(url)).replaceAll(`"${name}"`, JSON.stringify(url));
	const run = await import(moduleUrl(code));
	cleanups.push(() => {
		run.resetFlutterRun();
		Reflect.deleteProperty(globalThis, key);
	});
	return { run, state };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});
const snapshot = {
	sessionId: 'run-test',
	action: 'run',
	status: 'running',
	command: 'flutter run',
	exitCode: null,
	output: [],
	nextSequence: 0,
	truncated: false
};

describe('shared Flutter session controller', () => {
	test('starts a toolchain check without attaching a workspace project', async () => {
		let payload: unknown;
		const { run, state } = await controller(async (action, data) => {
			if (action === 'mobile-dev:flutter-tool-start') {
				payload = data;
				return { sessionId: 'doctor-test', command: 'fvm flutter doctor -v' };
			}
			return { ...snapshot, sessionId: 'doctor-test', action: 'doctor', status: 'exited', exitCode: 0 };
		});
		await run.startFlutterCommand('doctor');
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(payload).toEqual({ action: 'doctor' });
		expect(state.flutterRunAction).toBe('doctor');
	});

	test('multiple views restore one session with one pending status poll', async () => {
		let polls = 0;
		let finish!: (value: unknown) => void;
		const pending = new Promise((resolve) => {
			finish = resolve;
		});
		const { run, state } = await controller(async (action) => {
			if (action === 'mobile-dev:run-current') return snapshot;
			if (action === 'mobile-dev:run-status') {
				polls++;
				return pending;
			}
			throw new Error(action);
		});
		await Promise.all([run.restoreFlutterRun(), run.restoreFlutterRun()]);
		await run.restoreFlutterRun();
		expect(polls).toBe(1);
		finish({ ...snapshot, status: 'exited', exitCode: 0, output: [{ sequence: 1, data: 'done' }], nextSequence: 1 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(state.flutterRunStatus).toBe('exited');
		expect(run.flutterRunState.output).toEqual([{ sequence: 1, data: 'done' }]);
	});

	test('a failed start preserves the existing session and exposes the error', async () => {
		const { run, state } = await controller(async () => {
			throw new Error('Start failed');
		});
		Object.assign(state, { flutterRunSessionId: 'previous', flutterRunAction: 'run', flutterRunStatus: 'exited' });
		await run.startFlutterCommand('run', { projectId: 'project', avdName: 'test' });
		expect(state.flutterRunSessionId).toBe('previous');
		expect(run.flutterRunState.error).toBe('Start failed');
		expect(run.flutterRunState.starting).toBe(false);
	});

	test('sign-out invalidates an in-flight restore and clears retained output', async () => {
		let finish!: (value: unknown) => void;
		const pending = new Promise((resolve) => {
			finish = resolve;
		});
		const { run, state } = await controller(async () => pending);
		const restore = run.restoreFlutterRun();
		run.resetFlutterRun();
		finish({ ...snapshot, output: [{ sequence: 1, data: 'private output' }] });
		await restore;
		expect(state.flutterRunSessionId).toBeNull();
		expect(run.flutterRunState.output).toEqual([]);
	});

	test('a command finishing its start after sign-out cannot restore session state', async () => {
		let finish!: (value: unknown) => void;
		const pending = new Promise((resolve) => {
			finish = resolve;
		});
		const { run, state } = await controller(async () => pending);
		const start = run.startFlutterCommand('run', { projectId: 'project', avdName: 'test' });
		run.resetFlutterRun();
		finish({ sessionId: 'late-session', command: 'flutter run' });
		await start;
		expect(state.flutterRunSessionId).toBeNull();
		expect(run.flutterRunState.command).toBe('');
	});

	test('reconnect recovers the terminal status when the command exited while offline', async () => {
		const { run, state } = await controller(async (action) =>
			action === 'mobile-dev:run-current'
				? null
				: {
						...snapshot,
						status: 'exited',
						exitCode: 0,
						output: [{ sequence: 1, data: 'finished offline' }],
						nextSequence: 1
					}
		);
		Object.assign(state, { flutterRunSessionId: 'run-test', flutterRunAction: 'run', flutterRunStatus: 'running' });
		await run.restoreFlutterRun();
		expect(state.flutterRunStatus).toBe('exited');
		expect(run.flutterRunState.output).toEqual([{ sequence: 1, data: 'finished offline' }]);
	});
});

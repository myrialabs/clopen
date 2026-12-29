import ws, { onWsReconnect, onWsStatus } from '$frontend/utils/ws';
import { mobileDevState } from './mobile-dev.svelte';
import { appendMobileDevOutput } from '$frontend/utils/mobile-dev-output';
import type {
	MobileFlutterCommandAction,
	MobileFlutterRunOutput,
	MobileFlutterRunSnapshot
} from '$shared/types/mobile-dev';

export const flutterRunState = $state({
	command: '',
	output: [] as MobileFlutterRunOutput[],
	exitCode: null as number | null,
	truncated: false,
	error: '',
	errorAction: null as MobileFlutterCommandAction | null,
	starting: false,
	sending: false,
	stopping: false
});

type ProjectTarget = { projectId: string; path?: never } | { path: string; projectId?: never };
type RunTarget = ProjectTarget & { avdName: string; runArguments?: string; makeTarget?: string };
type RunInput = 'hot-reload' | 'hot-restart' | 'license-accept' | 'license-reject';

let generation = 0;
let trackedSessionId: string | null = null;
let cursor = 0;
let restoring: Promise<void> | null = null;
let startGeneration = 0;

function applySnapshot(snapshot: MobileFlutterRunSnapshot): void {
	mobileDevState.flutterRunSessionId = snapshot.sessionId;
	mobileDevState.flutterRunAction = snapshot.action;
	mobileDevState.flutterRunStatus = snapshot.status;
	flutterRunState.command = snapshot.command;
	flutterRunState.exitCode = snapshot.exitCode;
	flutterRunState.truncated ||= snapshot.truncated;
	const output = snapshot.output.filter((chunk) => chunk.sequence > cursor);
	if (output.length > 0) {
		flutterRunState.output = appendMobileDevOutput(flutterRunState.output, output);
	}
	cursor = Math.max(cursor, snapshot.nextSequence);
}

function trackSession(sessionId: string): void {
	if (trackedSessionId === sessionId) return;
	trackedSessionId = sessionId;
	const request = ++generation;
	void (async () => {
		while (request === generation && mobileDevState.flutterRunSessionId === sessionId) {
			try {
				const snapshot = await ws.http('mobile-dev:run-status', { sessionId, after: cursor });
				if (request !== generation) return;
				applySnapshot(snapshot);
				flutterRunState.error = '';
				if (snapshot.status === 'exited' || snapshot.status === 'failed') break;
			} catch (cause) {
				if (request !== generation) return;
				flutterRunState.error = cause instanceof Error ? cause.message : String(cause);
				flutterRunState.errorAction = mobileDevState.flutterRunAction;
				break;
			}
			await new Promise<void>((resolve) => window.setTimeout(resolve, 500));
		}
		if (request === generation) trackedSessionId = null;
	})();
}

function resetOutput(): void {
	flutterRunState.output = [];
	flutterRunState.command = '';
	flutterRunState.exitCode = null;
	flutterRunState.truncated = false;
	flutterRunState.error = '';
	flutterRunState.errorAction = null;
	cursor = 0;
}

export function restoreFlutterRun(): Promise<void> {
	if (restoring) return restoring;
	const request = generation;
	const promise = (async () => {
		let snapshot = await ws.http('mobile-dev:run-current', {});
		if (request !== generation) return;
		const previousId = mobileDevState.flutterRunSessionId;
		if (!snapshot && previousId) {
			try {
				snapshot = await ws.http('mobile-dev:run-status', { sessionId: previousId, after: cursor });
			} catch (cause) {
				if (request !== generation) return;
				mobileDevState.flutterRunSessionId = null;
				mobileDevState.flutterRunAction = null;
				mobileDevState.flutterRunStatus = null;
				flutterRunState.error = cause instanceof Error ? cause.message : String(cause);
				return;
			}
		}
		if (request !== generation) return;
		if (!snapshot) return;
		if (mobileDevState.flutterRunSessionId !== snapshot.sessionId || !flutterRunState.command) {
			resetOutput();
		}
		applySnapshot(snapshot);
		if (snapshot.action === 'run') mobileDevState.flutterRunDockOpen = true;
		if (snapshot.status === 'running' || snapshot.status === 'stopping') trackSession(snapshot.sessionId);
	})().finally(() => {
		if (restoring === promise) restoring = null;
	});
	restoring = promise;
	return promise;
}

export async function startFlutterCommand(
	action: MobileFlutterCommandAction,
	target?: RunTarget | ProjectTarget
): Promise<void> {
	if (flutterRunState.starting || ['running', 'stopping'].includes(mobileDevState.flutterRunStatus ?? '')) return;
	flutterRunState.starting = true;
	flutterRunState.error = '';
	flutterRunState.errorAction = action;
	const request = generation;
	const startRequest = ++startGeneration;
	try {
		const result =
			action === 'run'
				? await ws.http('mobile-dev:run-start', target as RunTarget)
				: await ws.http('mobile-dev:flutter-tool-start', { ...target, action });
		if (request !== generation || startRequest !== startGeneration) return;
		generation++;
		trackedSessionId = null;
		resetOutput();
		mobileDevState.flutterRunSessionId = result.sessionId;
		mobileDevState.flutterRunAction = action;
		mobileDevState.flutterRunStatus = 'running';
		flutterRunState.command = result.command;
		if (action === 'run') mobileDevState.flutterRunDockOpen = true;
		trackSession(result.sessionId);
	} catch (cause) {
		if (startRequest === startGeneration)
			flutterRunState.error = cause instanceof Error ? cause.message : String(cause);
	} finally {
		if (startRequest === startGeneration) flutterRunState.starting = false;
	}
}

export async function sendFlutterInput(input: RunInput): Promise<void> {
	const sessionId = mobileDevState.flutterRunSessionId;
	if (!sessionId || mobileDevState.flutterRunStatus !== 'running' || flutterRunState.sending) return;
	flutterRunState.sending = true;
	flutterRunState.error = '';
	flutterRunState.errorAction = mobileDevState.flutterRunAction;
	const request = generation;
	try {
		const result = await ws.http('mobile-dev:run-input', { sessionId, input });
		if (request !== generation) return;
		if (!result.sent) throw new Error('Flutter command is no longer accepting input. Refresh Mobile Dev to reconnect.');
	} catch (cause) {
		if (request === generation) flutterRunState.error = cause instanceof Error ? cause.message : String(cause);
	} finally {
		if (request === generation) flutterRunState.sending = false;
	}
}

export async function stopFlutterCommand(): Promise<void> {
	const sessionId = mobileDevState.flutterRunSessionId;
	if (!sessionId || mobileDevState.flutterRunStatus !== 'running' || flutterRunState.stopping) return;
	flutterRunState.stopping = true;
	flutterRunState.error = '';
	flutterRunState.errorAction = mobileDevState.flutterRunAction;
	const request = generation;
	try {
		const result = await ws.http('mobile-dev:run-stop', { sessionId });
		if (request !== generation) return;
		if (result.stopping) mobileDevState.flutterRunStatus = 'stopping';
		trackSession(sessionId);
	} catch (cause) {
		if (request === generation) flutterRunState.error = cause instanceof Error ? cause.message : String(cause);
	} finally {
		if (request === generation) flutterRunState.stopping = false;
	}
}

export function resetFlutterRun(): void {
	generation++;
	startGeneration++;
	trackedSessionId = null;
	restoring = null;
	resetOutput();
	flutterRunState.starting = false;
	flutterRunState.sending = false;
	flutterRunState.stopping = false;
	mobileDevState.flutterRunSessionId = null;
	mobileDevState.flutterRunAction = null;
	mobileDevState.flutterRunStatus = null;
	mobileDevState.flutterRunDockOpen = false;
	mobileDevState.flutterRunOutputOpen = false;
}

const offStatus = onWsStatus((connected) => {
	if (connected) return;
	generation++;
	startGeneration++;
	trackedSessionId = null;
	restoring = null;
	flutterRunState.starting = false;
	flutterRunState.sending = false;
	flutterRunState.stopping = false;
});
const offReconnect = onWsReconnect(() => {
	void restoreFlutterRun().catch(() => {});
});
if (import.meta.hot)
	import.meta.hot.dispose(() => {
		generation++;
		offStatus();
		offReconnect();
	});

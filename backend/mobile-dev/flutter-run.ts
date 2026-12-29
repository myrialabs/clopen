import { PtyKitManager, type Session } from '@myrialabs/ptykit/core';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { FILTERED_NAMES } from '$backend/utils/env';
import { ws } from '$backend/utils/ws';
import type { MobileDevInspection } from '$shared/types/mobile-dev';
import { inspectMobileDev, getAndroidEmulatorTarget } from './service';
import { getFvmEnvironment, resolveFvmBinary } from './fvm';
import { resolveJavaToolchain } from './toolchain';
import { readMakefileTargets } from './project';
import { resolveBinary } from '../utils/cli';
import { refreshProcessPath } from '../utils/path-enrich';

const MAX_OUTPUT_CHUNKS = 1_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const SESSION_RETENTION_MS = 5 * 60_000;

type RunStatus = 'running' | 'stopping' | 'exited' | 'failed';
export type FlutterCommandAction = 'run' | 'doctor' | 'licenses' | 'clean' | 'pub-get' | 'analyze';
type RunInput = 'hot-reload' | 'hot-restart' | 'license-accept' | 'license-reject';

export function resolveFlutterToolScope(
	action: Exclude<FlutterCommandAction, 'run'>,
	target: { projectId?: string; path?: string }
): 'toolchain' | 'project' | 'folder' {
	if (target.projectId && target.path) throw new Error('Select one project or folder first.');
	if (target.projectId) return 'project';
	if (target.path) return 'folder';
	if (action === 'doctor' || action === 'licenses') return 'toolchain';
	throw new Error('Select a project or folder before running this command.');
}

interface OutputChunk {
	sequence: number;
	data: string;
}

interface FlutterRunSession {
	id: string;
	ownerConnectionId: string;
	ownerUserId: string | null;
	projectId: string | null;
	action: FlutterCommandAction;
	avdName: string;
	command: string;
	session: Session;
	status: RunStatus;
	exitCode: number | null;
	chunks: OutputChunk[];
	nextSequence: number;
	outputBytes: number;
	retentionTimer: ReturnType<typeof setTimeout> | null;
}

const manager = new PtyKitManager({
	scrollback: MAX_OUTPUT_CHUNKS,
	idleTtl: null,
	retainExitedMs: SESSION_RETENTION_MS,
	outputCoalesceMs: 24,
	env: { sanitize: true, exclude: [...FILTERED_NAMES] }
});

const sessions = new Map<string, FlutterRunSession>();
let activeSessionId: string | null = null;
let startInProgress = false;

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function powerShellQuote(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

export function buildFlutterRunCommand(executable: string, args: string[], windows = process.platform === 'win32'): string {
	if (windows) {
		return `& ${powerShellQuote(executable)} ${args.map(powerShellQuote).join(' ')}; $code = $LASTEXITCODE; exit $code`;
	}
	return `exec ${[executable, ...args].map(shellQuote).join(' ')}`;
}

export function parseFlutterRunArguments(input: string): string[] {
	if (input.length > 2_048) throw new Error('Run arguments must be 2,048 characters or fewer.');
	const args: string[] = [];
	let token = '';
	let quote: 'single' | 'double' | null = null;
	let started = false;
	for (let index = 0; index < input.length; index++) {
		const char = input[index];
		if (char === '\n' || char === '\r') throw new Error('Run arguments must stay on one line.');
		if (char === '\\' && quote !== 'single') {
			const next = input[index + 1];
			if (next && (next === '\\' || next === '"' || next === "'" || /\s/.test(next))) {
				token += next;
				started = true;
				index++;
				continue;
			}
			token += char;
			started = true;
			continue;
		}
		if (quote) {
			if ((quote === 'single' && char === "'") || (quote === 'double' && char === '"')) quote = null;
			else token += char;
			started = true;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char === "'" ? 'single' : 'double';
			started = true;
			continue;
		}
		if (/\s/.test(char)) {
			if (started) {
				args.push(token);
				token = '';
				started = false;
			}
			continue;
		}
		token += char;
		started = true;
	}
	if (quote) throw new Error('Close the quote in Run arguments.');
	if (started) args.push(token);
	if (args.length > 64) throw new Error('Run arguments must contain 64 arguments or fewer.');
	if (args.some((arg) => arg === '-d' || arg === '--device-id' || arg.startsWith('--device-id='))) {
		throw new Error('Choose the target device from the AVD selector.');
	}
	return args;
}

export async function makeRunEnvironment(inspection: MobileDevInspection, executable: string, fvmBinary: string | null): Promise<Record<string, string>> {
	const sdk = inspection.androidSdk.path;
	const java = (await resolveJavaToolchain())?.home ?? null;
	const pathEntries = [
		dirname(executable),
		...(inspection.androidCli.path ? [dirname(inspection.androidCli.path)] : []),
		...(java ? [join(java, 'bin')] : []),
		...(sdk
			? ['platform-tools', 'emulator', join('cmdline-tools', 'latest', 'bin')]
				.map((entry) => join(sdk, entry))
				.filter((path) => existsSync(path))
			: [])
	];
	const seen = new Set<string>();
	const mergedPath = [...pathEntries, ...(process.env.PATH || process.env.Path || '').split(delimiter)]
		.filter(Boolean)
		.filter((path) => {
			const key = process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.join(delimiter);
	const env: Record<string, string> = { PATH: mergedPath };
	if (java) env.JAVA_HOME = java;
	if (sdk) {
		env.ANDROID_HOME = sdk;
		env.ANDROID_SDK_ROOT = sdk;
	}
	if (fvmBinary) Object.assign(env, getFvmEnvironment(fvmBinary));
	return env;
}

function ownsSession(session: FlutterRunSession, connectionId: string, userId: string | null): boolean {
	return session.ownerUserId ? session.ownerUserId === userId : session.ownerConnectionId === connectionId;
}

function getOwnedSession(sessionId: string, connectionId: string, userId: string | null): FlutterRunSession {
	const session = sessions.get(sessionId);
	if (!session || !ownsSession(session, connectionId, userId)) throw new Error('Flutter run session was not found.');
	return session;
}

function appendOutput(session: FlutterRunSession, data: string): void {
	let chunk = data;
	if (chunk.length > MAX_OUTPUT_BYTES) chunk = chunk.slice(-MAX_OUTPUT_BYTES);
	session.chunks.push({ sequence: session.nextSequence++, data: chunk });
	session.outputBytes += chunk.length;
	while (session.chunks.length > MAX_OUTPUT_CHUNKS || session.outputBytes > MAX_OUTPUT_BYTES) {
		const removed = session.chunks.shift();
		if (!removed) break;
		session.outputBytes -= removed.data.length;
	}
}

function finishSession(session: FlutterRunSession, exitCode: number): void {
	if (session.status !== 'stopping') session.status = exitCode === 0 ? 'exited' : 'failed';
	else session.status = 'exited';
	session.exitCode = exitCode;
	if (activeSessionId === session.id) activeSessionId = null;
	if (session.retentionTimer) clearTimeout(session.retentionTimer);
	session.retentionTimer = setTimeout(() => sessions.delete(session.id), SESSION_RETENTION_MS);
	session.retentionTimer.unref?.();
}

export async function startFlutterRun(options: {
	projectId: string | null;
	projectPath: string;
	avdName: string;
	runArguments?: string;
	makeTarget?: string;
	connectionId: string;
	userId: string | null;
}): Promise<{ sessionId: string; command: string }> {
	return startFlutterCommand('run', options);
}

export async function startFlutterTool(action: Exclude<FlutterCommandAction, 'run'>, options: {
	projectId: string | null;
	projectPath: string;
	connectionId: string;
	userId: string | null;
}): Promise<{ sessionId: string; command: string }> {
	return startFlutterCommand(action, options);
}

async function startFlutterCommand(action: FlutterCommandAction, options: {
	projectId: string | null;
	projectPath: string;
	avdName?: string;
	runArguments?: string;
	makeTarget?: string;
	connectionId: string;
	userId: string | null;
}): Promise<{ sessionId: string; command: string }> {
	if (startInProgress) throw new Error('A Flutter run is already starting.');
	if (activeSessionId && ['running', 'stopping'].includes(sessions.get(activeSessionId)?.status ?? '')) {
		throw new Error('A Flutter command is already active. Stop it before starting another.');
	}
	startInProgress = true;
	try {
		await refreshProcessPath();
		const avd = action === 'run' && options.avdName ? await getAndroidEmulatorTarget(options.avdName) : null;
		if (action === 'run' && !avd?.ready) throw new Error('Start the selected emulator and wait until Android is ready.');
		const fvmBinary = resolveFvmBinary();
		const flutterBinary = resolveBinary('flutter');
		const makeTarget = action === 'run' ? options.makeTarget?.trim() ?? '' : '';
		const makeBinary = makeTarget
			? ['make', 'gmake', 'mingw32-make']
				.map((name) => resolveBinary(name))
				.find((path): path is string => Boolean(path)) ?? null
			: null;
		const executable = makeTarget ? makeBinary : fvmBinary ?? flutterBinary;
		if (makeTarget && !(await readMakefileTargets(options.projectPath)).includes(makeTarget)) {
			throw new Error('Select a target listed in the project Makefile.');
		}
		if (!executable) {
			throw new Error(
				makeTarget ? 'Install make or choose Flutter Run.' : 'Install FVM or Flutter before running Flutter commands.'
			);
		}

		let flutterArgs: string[];
		switch (action) {
			case 'run':
				flutterArgs = makeTarget
					? [makeTarget]
					: ['run', '-d', avd!.serial, ...parseFlutterRunArguments(options.runArguments ?? '')];
				break;
			case 'doctor':
				flutterArgs = ['doctor', '-v'];
				break;
			case 'licenses':
				flutterArgs = ['doctor', '--android-licenses'];
				break;
			case 'pub-get':
				flutterArgs = ['pub', 'get'];
				break;
			default:
				flutterArgs = [action];
		}

		const args = fvmBinary && !makeTarget ? ['flutter', ...flutterArgs] : flutterArgs;
		const command = makeTarget
			? `make ${makeTarget}`
			: `${fvmBinary ? 'fvm' : 'flutter'} ${args.join(' ')}`;
		const id = crypto.randomUUID();
		const inspection = await inspectMobileDev();
		const environmentExecutable = fvmBinary ?? flutterBinary ?? executable;
		const session = await manager.createSession({
			sessionId: id,
			namespace: `mobile-dev:${options.projectId ?? options.connectionId}`,
			cwd: options.projectPath,
			cols: 120,
			rows: 32,
			env: await makeRunEnvironment(inspection, environmentExecutable, fvmBinary)
		});
		const record: FlutterRunSession = {
			id,
			ownerConnectionId: options.connectionId,
			ownerUserId: options.userId,
			projectId: options.projectId,
			action,
			avdName: options.avdName ?? '',
			command,
			session,
			status: 'running',
			exitCode: null,
			chunks: [],
			nextSequence: 1,
			outputBytes: 0,
			retentionTimer: null
		};
		sessions.set(id, record);
		activeSessionId = id;
		session.addDataListener((data) => appendOutput(record, data));
		session.addExitListener((event) => finishSession(record, event.exitCode));
		if (session.status === 'exited') finishSession(record, session.exitCode ?? 1);
		else if (!session.write(`${buildFlutterRunCommand(executable, args)}\r`)) {
			manager.killSession(id, 'SIGTERM');
			finishSession(record, -1);
			throw new Error('Could not start Flutter in the project terminal.');
		}
		return { sessionId: id, command };
	} finally {
		startInProgress = false;
	}
}

export function getFlutterRunStatus(sessionId: string, connectionId: string, userId: string | null, after: number) {
	const session = getOwnedSession(sessionId, connectionId, userId);
	return sessionSnapshot(session, after);
}

function sessionSnapshot(session: FlutterRunSession, after: number) {
	const cursor = Math.max(0, Math.floor(after));
	const firstSequence = session.chunks[0]?.sequence ?? session.nextSequence;
	return {
		sessionId: session.id,
		action: session.action,
		status: session.status,
		command: session.command,
		exitCode: session.exitCode,
		output: session.chunks.filter((chunk) => chunk.sequence > cursor),
		nextSequence: session.nextSequence - 1,
		truncated: cursor < firstSequence - 1
	};
}

export function getCurrentFlutterRun(connectionId: string, userId: string | null) {
	if (!activeSessionId) return null;
	const session = sessions.get(activeSessionId);
	if (!session || !ownsSession(session, connectionId, userId)) return null;
	return sessionSnapshot(session, 0);
}

export function sendFlutterRunInput(sessionId: string, connectionId: string, userId: string | null, input: RunInput): boolean {
	const session = getOwnedSession(sessionId, connectionId, userId);
	if (session.status !== 'running') return false;
	if (input === 'license-accept' || input === 'license-reject') {
		if (session.action !== 'licenses') return false;
		return session.session.write(input === 'license-accept' ? 'y\r' : 'n\r');
	}
	if (session.action !== 'run') return false;
	return session.session.write(input === 'hot-reload' ? 'r' : 'R');
}

export function stopFlutterRun(sessionId: string, connectionId: string, userId: string | null): boolean {
	const session = getOwnedSession(sessionId, connectionId, userId);
	if (session.status !== 'running') return false;
	session.status = 'stopping';
	session.session.cancel();
	const timer = setTimeout(() => {
		if (session.status === 'stopping') {
			manager.killSession(session.id, 'SIGTERM');
			finishSession(session, -1);
		}
	}, 2_500);
	timer.unref?.();
	return true;
}

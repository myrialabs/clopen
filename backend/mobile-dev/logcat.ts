import { randomUUID } from 'node:crypto';
import type { MobileLogcatStatus } from '$shared/types/mobile-dev';
import { inspectMobileDev } from './service';

const MAX_OUTPUT_CHUNKS = 1_000;
const MAX_OUTPUT_CHARS = 1_000_000;
const SESSION_RETENTION_MS = 5 * 60_000;

interface OutputChunk {
	sequence: number;
	data: string;
}

interface LogcatSession {
	id: string;
	ownerConnectionId: string;
	ownerUserId: string | null;
	deviceSerial: string;
	deviceModel: string | null;
	emulator: boolean;
	child: ReturnType<typeof Bun.spawn>;
	status: MobileLogcatStatus;
	exitCode: number | null;
	chunks: OutputChunk[];
	nextSequence: number;
	outputChars: number;
	retentionTimer: ReturnType<typeof setTimeout> | null;
}

const sessions = new Map<string, LogcatSession>();
const startingOwners = new Set<string>();

function ownsSession(session: LogcatSession, connectionId: string, userId: string | null): boolean {
	return session.ownerUserId ? session.ownerUserId === userId : session.ownerConnectionId === connectionId;
}

function getOwnedSession(sessionId: string, connectionId: string, userId: string | null): LogcatSession {
	const session = sessions.get(sessionId);
	if (!session || !ownsSession(session, connectionId, userId)) throw new Error('Logcat session was not found.');
	return session;
}

function appendOutput(session: LogcatSession, data: string): void {
	let chunk = data;
	if (chunk.length > MAX_OUTPUT_CHARS) chunk = chunk.slice(-MAX_OUTPUT_CHARS);
	session.chunks.push({ sequence: session.nextSequence++, data: chunk });
	session.outputChars += chunk.length;
	while (session.chunks.length > MAX_OUTPUT_CHUNKS || session.outputChars > MAX_OUTPUT_CHARS) {
		const removed = session.chunks.shift();
		if (!removed) break;
		session.outputChars -= removed.data.length;
	}
}

async function consumeOutput(stream: ReadableStream<Uint8Array>, session: LogcatSession, prefix = ''): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = decoder.decode(value, { stream: true });
			if (chunk) appendOutput(session, `${prefix}${chunk}`);
		}
		const tail = decoder.decode();
		if (tail) appendOutput(session, `${prefix}${tail}`);
	} finally {
		reader.releaseLock();
	}
}

function scheduleSessionCleanup(session: LogcatSession): void {
	if (session.retentionTimer) clearTimeout(session.retentionTimer);
	session.retentionTimer = setTimeout(() => sessions.delete(session.id), SESSION_RETENTION_MS);
}

export async function startLogcat(
	deviceSerial: string,
	connectionId: string,
	userId: string | null
): Promise<{ sessionId: string; deviceSerial: string; deviceModel: string | null; emulator: boolean }> {
	if (!deviceSerial || deviceSerial.length > 256) throw new Error('Select an Android device for Logcat.');
	const owner = userId ? `user:${userId}` : `connection:${connectionId}`;
	if (startingOwners.has(owner)) throw new Error('A Logcat session is already starting.');
	const activeSession = [...sessions.values()].find(
		(session) =>
			ownsSession(session, connectionId, userId) && (session.status === 'running' || session.status === 'stopping')
	);
	if (activeSession) throw new Error('Stop the current Logcat session before starting another.');
	startingOwners.add(owner);
	try {
		const inspection = await inspectMobileDev();
		const device = inspection.devices.find((entry) => entry.serial === deviceSerial);
		if (!device)
			throw new Error('The selected Android device is no longer connected. Refresh the device list and try again.');
		if (device.status !== 'device')
			throw new Error(`Android device ${deviceSerial} is ${device.status}. Authorize it before starting Logcat.`);
		const adb = inspection.adb.path;
		if (!adb) throw new Error('Android Debug Bridge was not found. Install Android Command-line Tools first.');

		const child = Bun.spawn([adb, '-s', device.serial, 'logcat', '-v', 'time'], {
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			env: process.env
		});
		const session: LogcatSession = {
			id: randomUUID(),
			ownerConnectionId: connectionId,
			ownerUserId: userId,
			deviceSerial: device.serial,
			deviceModel: device.model,
			emulator: device.emulator,
			child,
			status: 'running',
			exitCode: null,
			chunks: [],
			nextSequence: 1,
			outputChars: 0,
			retentionTimer: null
		};
		sessions.set(session.id, session);
		void Promise.all([
			consumeOutput(child.stdout, session),
			consumeOutput(child.stderr, session, '[adb] '),
			child.exited
		])
			.then(([, , exitCode]) => {
				session.exitCode = exitCode;
				session.status = session.status === 'stopping' || exitCode === 0 ? 'stopped' : 'failed';
				scheduleSessionCleanup(session);
			})
			.catch((cause: unknown) => {
				appendOutput(session, `\nLogcat process failed: ${cause instanceof Error ? cause.message : String(cause)}\n`);
				session.status = 'failed';
				scheduleSessionCleanup(session);
			});
		return { sessionId: session.id, deviceSerial: device.serial, deviceModel: device.model, emulator: device.emulator };
	} finally {
		startingOwners.delete(owner);
	}
}

export function getLogcatStatus(sessionId: string, connectionId: string, userId: string | null, after: number) {
	const session = getOwnedSession(sessionId, connectionId, userId);
	const cursor = Math.max(0, Math.floor(after));
	const firstSequence = session.chunks[0]?.sequence ?? session.nextSequence;
	return {
		sessionId: session.id,
		deviceSerial: session.deviceSerial,
		deviceModel: session.deviceModel,
		emulator: session.emulator,
		status: session.status,
		exitCode: session.exitCode,
		output: session.chunks.filter((chunk) => chunk.sequence > cursor),
		nextSequence: session.nextSequence - 1,
		truncated: cursor < firstSequence - 1
	};
}

export function stopLogcat(sessionId: string, connectionId: string, userId: string | null): { stopping: boolean } {
	const session = getOwnedSession(sessionId, connectionId, userId);
	if (session.status !== 'running') return { stopping: false };
	session.status = 'stopping';
	session.child.kill();
	const timer = setTimeout(() => {
		if (session.status === 'stopping') session.child.kill('SIGKILL');
	}, 2_500);
	timer.unref();
	return { stopping: true };
}

export function stopConnectionLogcats(connectionId: string): void {
	for (const session of sessions.values()) {
		if (session.ownerConnectionId === connectionId && session.status === 'running') {
			stopLogcat(session.id, connectionId, session.ownerUserId);
		}
	}
}

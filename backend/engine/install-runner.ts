/**
 * System Tool Install Runner
 *
 * Spawns install recipes via Bun.spawn (non-interactive), streams stdout
 * and stderr to subscribed WebSocket clients, buffers recent output in a
 * bounded ring buffer so late subscribers (or re-connecting clients) can
 * catch up, and supports cancellation.
 *
 * Session model:
 *  - One active session per ToolId (prevents duplicate installs).
 *  - A session survives client navigation: output continues to accumulate
 *    in the ring buffer and the run completes regardless of who is listening.
 *  - After exit, the session remains in memory for RETENTION_MS so the
 *    frontend can retrieve final state (exit code + log), then GC'd.
 *
 * Security: install recipes are constructed server-side only. The client
 * may only pick a tool id; it cannot supply arbitrary command strings.
 */

import { freemem, totalmem } from 'node:os';
import { debug } from '$shared/utils/logger';
import { ws } from '$backend/utils/ws';
import { getCleanSpawnEnv } from '$backend/utils/env';
import { refreshProcessPath } from '$backend/utils/path-enrich';
import { ensureCurlAvailable } from '$backend/utils/static-curl';
import type { AndroidAvdSelection } from '$shared/types/mobile-dev';
import type { Recipe, ToolId } from './install-recipes';
import { chromeLinuxLibrariesCommand, getChromeExecutablePath, knownStackEnginePackages, missingChromeLibraries, removeIncompleteChromeBuilds, resolveRecipe } from './install-recipes';
import { ensureStackProject, staleStackDependencies, sweepOrphanedModules } from './stack-project';
import { invalidateEngineCliCache } from './engine-cli';

const RING_BUFFER_LINES = 10_000;
const RETENTION_MS = 5 * 60 * 1000;

/**
 * Ensure a recipe's working directory is ready before `bun add` runs there.
 * Engine recipes install into the clopen-managed stack dir
 * (`~/.clopen/stack/engines`), whose package.json both roots the install and
 * carries the `trustedDependencies` that let engine CLI postinstalls run.
 */
function ensureRecipeCwd(recipe: Recipe): void {
	if (!recipe.cwd) return;
	ensureStackProject(recipe.cwd);
}

export type SessionStatus = 'running' | 'success' | 'failed' | 'cancelled';

interface RingBuffer {
	lines: string[];
	total: number;
}

interface Session {
	id: string;
	tool: ToolId;
	recipe: Recipe;
	proc: ReturnType<typeof Bun.spawn> | null;
	status: SessionStatus;
	exitCode: number | null;
	startedAt: number;
	endedAt: number | null;
	buffer: RingBuffer;
	retentionTimer: ReturnType<typeof setTimeout> | null;
	/** Current partial line per stream (for line-based chunking). */
	pending: { stdout: string; stderr: string };
}

const sessions = new Map<string, Session>();
const activeByTool = new Map<ToolId, string>();
/** Run promise per session, so callers can await an install they didn't start. */
const runs = new Map<string, Promise<void>>();

function newRingBuffer(): RingBuffer {
	return { lines: [], total: 0 };
}

function pushLine(buf: RingBuffer, line: string): void {
	buf.lines.push(line);
	buf.total += 1;
	if (buf.lines.length > RING_BUFFER_LINES) {
		buf.lines.splice(0, buf.lines.length - RING_BUFFER_LINES);
	}
}

function scheduleRetention(session: Session): void {
	if (session.retentionTimer) clearTimeout(session.retentionTimer);
	session.retentionTimer = setTimeout(() => {
		sessions.delete(session.id);
		runs.delete(session.id);
		if (activeByTool.get(session.tool) === session.id) {
			activeByTool.delete(session.tool);
		}
	}, RETENTION_MS);
}

function sessionSnapshot(session: Session) {
	return {
		sessionId: session.id,
		tool: session.tool,
		status: session.status,
		exitCode: session.exitCode,
		startedAt: session.startedAt,
		endedAt: session.endedAt,
		totalLines: session.buffer.total,
		recentLines: session.buffer.lines.slice(),
		displayCommand: session.recipe.displayCommand ?? ''
	};
}

function emitStream(session: Session, stream: 'stdout' | 'stderr', chunk: string): void {
	// Buffer partial lines so subscribers receive whole lines at a time.
	const prev = session.pending[stream] + chunk;
	const parts = prev.split(/\r?\n/);
	session.pending[stream] = parts.pop() ?? '';
	for (const line of parts) {
		pushLine(session.buffer, line);
		ws.emit.signedIn('stack:install-stream', {
			sessionId: session.id,
			tool: session.tool,
			type: stream,
			line
		});
	}
}

function flushPending(session: Session): void {
	for (const stream of ['stdout', 'stderr'] as const) {
		const remaining = session.pending[stream];
		if (remaining) {
			pushLine(session.buffer, remaining);
			ws.emit.signedIn('stack:install-stream', {
				sessionId: session.id,
				tool: session.tool,
				type: stream,
				line: remaining
			});
			session.pending[stream] = '';
		}
	}
}

async function pipeStream(
	session: Session,
	stream: ReadableStream<Uint8Array> | null,
	kind: 'stdout' | 'stderr'
): Promise<void> {
	if (!stream) return;
	const decoder = new TextDecoder();
	const reader = stream.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = decoder.decode(value, { stream: true });
			emitStream(session, kind, chunk);
		}
		const tail = decoder.decode();
		if (tail) emitStream(session, kind, tail);
	} catch (err) {
		debug.warn('path', `[install:${session.id}] stream read error (${kind}):`, err);
	} finally {
		try { reader.releaseLock(); } catch { /* ignore */ }
	}
}

export class InstallAlreadyRunningError extends Error {
	constructor(public sessionId: string, public tool: ToolId) {
		super(`Install already running for ${tool}`);
	}
}

export class InstallNotAutoInstallableError extends Error {
	constructor(public tool: ToolId, public reason: string) {
		super(`Cannot auto-install ${tool}: ${reason}`);
	}
}

function finalizeSession(session: Session, preferredStatus: SessionStatus, exitCode: number): void {
	// `cancelled` (set preemptively by cancelInstall) or earlier failure paths
	// must not be overwritten by the caller's preferred status.
	if (session.status === 'running') {
		session.status = preferredStatus;
	}
	session.exitCode = exitCode;
	session.endedAt = Date.now();
	session.proc = null;

	// An install can replace the binary a previous resolution cached (a user's
	// own older copy on PATH, or a stub swapped for the real thing at the same
	// path), so the next lookup must probe again rather than trust the cache.
	invalidateEngineCliCache(session.tool);

	debug.log('path', `[install:${session.id}] Finished status=${session.status} exit=${exitCode}`);

	ws.emit.signedIn('stack:install-finished', {
		sessionId: session.id,
		tool: session.tool,
		status: session.status,
		exitCode: exitCode ?? -1,
		endedAt: session.endedAt
	});

	scheduleRetention(session);
}

async function runStreamedProcess(session: Session, proc: ReturnType<typeof Bun.spawn>): Promise<number> {
	const [, , exitCode] = await Promise.all([
		pipeStream(session, proc.stdout as ReadableStream<Uint8Array>, 'stdout'),
		pipeStream(session, proc.stderr as ReadableStream<Uint8Array>, 'stderr'),
		proc.exited
	]);
	flushPending(session);
	return exitCode;
}

function formatBytes(bytes: number): string {
	const mb = bytes / (1024 * 1024);
	if (mb < 1024) return `${mb.toFixed(0)} MB`;
	return `${(mb / 1024).toFixed(1)} GB`;
}

/**
 * Build a human-readable hint for non-zero exit codes that likely indicate
 * an environmental problem (OOM kill, external termination) rather than a
 * recipe bug. Returns null when no specific guidance applies.
 *
 * Shells propagate signals as `128 + signum`: 137 = SIGKILL (OOM killer on
 * Linux), 143 = SIGTERM. On a cancelled session we skip the hint — the UI
 * already labels the run as "Cancelled".
 */
function explainFailure(exitCode: number, cancelled: boolean): string | null {
	if (cancelled) return null;
	if (exitCode === 137) {
		const total = formatBytes(totalmem());
		const free = formatBytes(freemem());
		return [
			'',
			'⚠ Exit 137 — the process was killed (SIGKILL), almost always by the kernel out-of-memory killer.',
			`  System memory: total=${total}, free=${free}.`,
			'  Common causes: low-RAM VPS / container / WSL without enough swap. Installer subprocesses can briefly peak at several hundred MB of memory.',
			'  Remedies: add swap, raise the container memory limit, or run the install command in a shell with more memory, then retry.'
		].join('\n');
	}
	if (exitCode === 143) {
		return '\n⚠ Exit 143 — the process received SIGTERM (external termination). Possible causes: systemd/container shutdown, manual kill, or an orchestrator timeout.';
	}
	return null;
}

async function runInstall(session: Session, env: Record<string, string>): Promise<void> {
	const { recipe } = session;
	let proc: ReturnType<typeof Bun.spawn>;

	// Ensure curl is available when the recipe shells out to it. Prepends
	// the static-curl directory to PATH when a managed binary is staged.
	if (recipe.requiresCurl) {
		try {
			const curlDir = await ensureCurlAvailable((event) => {
				emitStream(session, 'stdout', `» curl: ${event.message}\n`);
			});
			if (curlDir) {
				env.PATH = `${curlDir}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? ''}`;
			}
		} catch (err) {
			emitStream(session, 'stderr', `curl setup failed: ${err instanceof Error ? err.message : String(err)}\n`);
			finalizeSession(session, 'failed', -1);
			return;
		}

		// Cancel may have fired while curl was being staged.
		if (session.status !== 'running') {
			finalizeSession(session, session.status, -1);
			return;
		}
	}

	const spawnArgs = recipe.shell
		? [recipe.shell.program, ...recipe.shell.args, ...recipe.command!]
		: recipe.command!;

	// Engine recipes install into a clopen-managed directory (recipe.cwd);
	// make sure it exists as a minimal bun project before `bun add` runs.
	ensureRecipeCwd(recipe);

	if (recipe.tool === 'chrome') {
		const removed = removeIncompleteChromeBuilds();
		if (removed.length > 0) emitStream(session, 'stdout', `» Removed an unfinished Chrome download: ${removed.join(', ')}\n`);
	}

	debug.log('path', `[install:${session.id}] Spawning: ${spawnArgs.join(' ')}${recipe.cwd ? ` (cwd: ${recipe.cwd})` : ''}`);

	try {
		proc = Bun.spawn(spawnArgs, {
			stdout: 'pipe',
			stderr: 'pipe',
			stdin: 'ignore',
			env,
			// Own process group so cancel reaches installer children too
			// (sdkmanager, avdmanager, Java, FVM) — killing just the wrapper
			// leaves them holding the output pipes until they finish.
			detached: true,
			...(recipe.cwd ? { cwd: recipe.cwd } : {})
		});
	} catch (err) {
		emitStream(session, 'stderr', `spawn failed: ${err instanceof Error ? err.message : String(err)}\n`);
		finalizeSession(session, 'failed', -1);
		return;
	}

	session.proc = proc;

	const exitCode = await runStreamedProcess(session, proc);
	if (exitCode !== 0) {
		const hint = explainFailure(exitCode, session.status === 'cancelled');
		if (hint) emitStream(session, 'stderr', hint + '\n');
	} else if (recipe.cwd && session.status === 'running') {
		await pruneStackDependencies(session, recipe.cwd, env);
	} else if (recipe.tool === 'chrome' && session.status === 'running' && !(await chromeCanRun(session))) {
		finalizeSession(session, 'failed', exitCode);
		return;
	}
	finalizeSession(session, exitCode === 0 ? 'success' : 'failed', exitCode);
}

/**
 * A downloaded Chrome that can't start is not an install. On Linux it links
 * to system libraries a minimal server lacks; say which, and how to add them.
 */
async function chromeCanRun(session: Session): Promise<boolean> {
	const executable = getChromeExecutablePath();
	if (!executable) return true;
	const missing = await missingChromeLibraries(executable);
	if (missing.length === 0) return true;
	emitStream(session, 'stderr', [
		'',
		`⚠ Chrome is downloaded, but this system lacks libraries it needs: ${missing.join(', ')}`,
		`  Add them, then install again: ${chromeLinuxLibrariesCommand()}`,
		''
	].join('\n'));
	return false;
}

/**
 * Drop what the stack project no longer needs, in two steps:
 *   1. `bun remove` packages it still declares but clopen no longer installs.
 *      Safe even while an older SDK still depends on one: bun keeps it as a
 *      transitive dependency until nothing needs it.
 *   2. Sweep node_modules entries bun.lock no longer resolves — bun leaves
 *      those behind on its own (see `sweepOrphanedModules`).
 *
 * Runs only after a successful install, so the previous set stays usable if
 * the install fails. A failed prune never fails the install that preceded it;
 * the leftover is retried after the next one.
 */
async function pruneStackDependencies(session: Session, cwd: string, env: Record<string, string>): Promise<void> {
	// Another install in the same dir may have extracted packages its bun.lock
	// write hasn't recorded yet; sweeping now would delete them. The last
	// install to finish does the cleanup instead.
	const sharing = [...sessions.values()].some(other =>
		other !== session && other.status === 'running' && other.recipe.cwd === cwd
	);
	if (sharing) return;

	const stale = staleStackDependencies(cwd, knownStackEnginePackages());
	if (stale.length > 0) await removeStackDependencies(session, cwd, env, stale);

	try {
		const swept = sweepOrphanedModules(cwd);
		if (swept.length > 0) emitStream(session, 'stdout', `» Removed leftover packages: ${swept.join(', ')}\n`);
	} catch (err) {
		emitStream(session, 'stderr', `Could not remove leftover packages: ${err instanceof Error ? err.message : String(err)}\n`);
	}
}

async function removeStackDependencies(session: Session, cwd: string, env: Record<string, string>, stale: string[]): Promise<void> {
	emitStream(session, 'stdout', `» Removing packages clopen no longer uses: ${stale.join(', ')}\n`);
	try {
		const proc = Bun.spawn(['bun', 'remove', ...stale], {
			stdout: 'pipe',
			stderr: 'pipe',
			stdin: 'ignore',
			env,
			cwd
		});
		session.proc = proc;
		const exitCode = await runStreamedProcess(session, proc);
		if (exitCode !== 0) {
			emitStream(session, 'stderr', `Could not remove unused packages (exit ${exitCode}); will retry after the next install.\n`);
		}
	} catch (err) {
		emitStream(session, 'stderr', `Could not remove unused packages: ${err instanceof Error ? err.message : String(err)}\n`);
	}
}

/**
 * Start installing `tool`. Progress streams to every signed-in device, so an
 * install clopen starts itself (startup repair) is as visible and cancellable
 * as one started from Settings → Agents → Install.
 */
export async function startInstall(tool: ToolId, options: { acceptLicenses?: boolean; flutterVersion?: string; androidAvd?: AndroidAvdSelection } = {}): Promise<Session> {
	await refreshProcessPath();

	const existing = activeByTool.get(tool);
	if (existing) {
		const session = sessions.get(existing);
		if (session && session.status === 'running') {
			throw new InstallAlreadyRunningError(existing, tool);
		}
	}

	const recipe = await resolveRecipe(tool, options);
	if (!recipe.autoInstallable || !recipe.command) {
		throw new InstallNotAutoInstallableError(tool, recipe.unavailableReason ?? 'Not auto-installable on this platform');
	}

	const id = crypto.randomUUID();
	const env = { ...getCleanSpawnEnv(), ...(recipe.env ?? {}) };

	const session: Session = {
		id,
		tool,
		recipe,
		proc: null,
		status: 'running',
		exitCode: null,
		startedAt: Date.now(),
		endedAt: null,
		buffer: newRingBuffer(),
		retentionTimer: null,
		pending: { stdout: '', stderr: '' }
	};

	sessions.set(id, session);
	activeByTool.set(tool, id);

	// Broadcast the session-started event so clients that subscribe mid-run can attach.
	// Emit it before the first stream line: clients ignore stream lines whose
	// sessionId isn't the one they currently track, so a banner sent first is
	// dropped (and would be wiped by the started handler on re-installs).
	ws.emit.signedIn('stack:install-started', {
		sessionId: id,
		tool,
		displayCommand: recipe.displayCommand ?? '',
		startedAt: session.startedAt
	});

	// Initial marker line so clients see something immediately.
	const banner = `$ ${recipe.displayCommand ?? ''}`;
	emitStream(session, 'stdout', banner + '\n');

	runs.set(id, runInstall(session, env).catch((err) => {
		debug.error('path', `[install:${id}] runner crash:`, err);
		emitStream(session, 'stderr', `runner crash: ${err instanceof Error ? err.message : String(err)}\n`);
		finalizeSession(session, 'failed', -1);
	}));

	return session;
}

/**
 * Resolve once the install has finished (success, failure or cancellation).
 * Resolves immediately for an unknown or already-collected session, so callers
 * can await without racing session retention.
 */
export function awaitInstall(sessionId: string): Promise<void> {
	return runs.get(sessionId) ?? Promise.resolve();
}

/** Stop the installer and everything it spawned, not just the top process. */
function terminateProcessTree(proc: ReturnType<typeof Bun.spawn>): void {
	if (process.platform === 'win32' && proc.pid) {
		try {
			Bun.spawn(['taskkill', '/PID', String(proc.pid), '/T', '/F'], {
				stdin: 'ignore',
				stdout: 'ignore',
				stderr: 'ignore'
			});
			return;
		} catch {
			// Fall through to the direct kill.
		}
	}
	try {
		// Negative pid signals the whole process group (see detached spawn).
		if (proc.pid) process.kill(-proc.pid, 'SIGTERM');
		else proc.kill();
	} catch {
		try {
			proc.kill();
		} catch {
			// Already dead — the exited promise will resolve regardless.
		}
	}
}

export function cancelInstall(sessionId: string): boolean {
	const session = sessions.get(sessionId);
	if (!session || session.status !== 'running') return false;
	session.status = 'cancelled';
	// `proc` may be null during the static-curl download phase; runInstall
	// re-checks status after each await and finalizes accordingly.
	if (session.proc) terminateProcessTree(session.proc);
	return true;
}

export function getSession(sessionId: string) {
	const session = sessions.get(sessionId);
	return session ? sessionSnapshot(session) : null;
}

export function getActiveSessionForTool(tool: ToolId) {
	const id = activeByTool.get(tool);
	if (!id) return null;
	const session = sessions.get(id);
	return session ? sessionSnapshot(session) : null;
}

export function listActiveSessions() {
	return Array.from(sessions.values()).map(sessionSnapshot);
}

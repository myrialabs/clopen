/**
 * The processes AI started with `clopen-detach`, per chat — registered,
 * watched, stopped.
 *
 * `clopen-detach` (detach.ts) starts a process detached from the engine
 * and drops a registration in the inbox. The stream manager tells this when
 * each chat's shell command starts and ends (any engine — it only needs the
 * tool call); when one that ran `clopen-detach` ends, its registrations are
 * claimed for that chat — `clopen-detach` has written them before the command
 * returns. What is claimed is listed until it exits or is stopped, survives a
 * Clopen restart through the database, and reaches every device through
 * presence. A process belongs to the chat that started it, but serves the
 * whole project: every chat of the project lists it while it runs (marked as
 * from another chat) and may read or stop it.
 */

import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import type { TrackedBackgroundTask, BackgroundTaskOutput } from '$shared/types/unified';
import { agentProcessQueries, type AgentProcessRow } from '../database/queries';
import { killProcessTree } from '../ports/kill';
import { LocalCommandRunner } from '../host/runner';
import { debug } from '$shared/utils/logger';
import { DETACH_COMMAND, type DetachRegistration } from './detach-shared';
import { detachDir, inboxDir } from './launcher';
import { isRegularFile, listProcesses, platform, readStdoutFiles, readTail, type ProcInfo } from './probe';

const LIVENESS_MS = 5_000;
/** How long an ended process stays listed (with how it ended). */
const ENDED_RETAIN_MS = 10 * 60_000;
/** A registration no chat command claims within this is not a chat's (a terminal's, say). */
const UNCLAIMED_RETAIN_MS = 60_000;
/**
 * Slack around a command's window for the moment `clopen-detach` registered.
 * Before: an engine's report of a call reaches Clopen after the call began —
 * Codex's registered 24ms before its command did. After: clock reads and file
 * writes once the result is in.
 */
const WINDOW_SLACK_BEFORE_MS = 3_000;
const WINDOW_SLACK_AFTER_MS = 2_000;

/** A process AI started with `clopen-detach`, as listed. */
export type AgentProcess = TrackedBackgroundTask & { chatSessionId: string; projectId: string };

/** A chat's shell command that ran `clopen-detach`, from its call to its result. */
interface ToolWindow {
	toolUseId: string;
	chatSessionId: string;
	projectId: string;
	projectPaths: string[];
	/** The command line as words (see words) — where a registration's program must appear. */
	command: string[];
	startedAt: number;
	endedAt: number | null;
}

interface Entry {
	row: AgentProcessRow;
	status: TrackedBackgroundTask['status'];
	endedAt?: string;
}

const runner = new LocalCommandRunner();

const processKey = (process: Pick<ProcInfo, 'pid' | 'startedAt'>) => `${process.pid}:${process.startedAt ?? 0}`;

/**
 * How a process `clopen-detach` started ended, as its supervisor recorded it
 * (`exits/<pid>.json`, see detach.ts): ended by a stop signal — a `kill` from
 * the AI restarting it, or from anyone — it was stopped; a non-zero exit is a
 * failure (a dev server that could not bind its port, say); zero a normal
 * finish. Null when nothing was recorded for this run of the pid. The record
 * is consumed.
 */
const STOP_SIGNALS = new Set(['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGKILL']);

function recordedEnd(pid: number, startedAt: number): 'completed' | 'failed' | 'stopped' | null {
	const file = join(detachDir(), 'exits', `${pid}.json`);
	try {
		const exit = JSON.parse(readFileSync(file, 'utf8')) as { code: number | null; signal: string | null; endedAt: number };
		rmSync(file, { force: true });
		// A record older than this run belongs to an earlier process with the same pid.
		if (exit.endedAt < startedAt - 1_000) return null;
		if (exit.signal && STOP_SIGNALS.has(exit.signal)) return 'stopped';
		return exit.code === 0 ? 'completed' : 'failed';
	} catch {
		return null;
	}
}

/** A command line as words, quotes dropped and paths reduced to their names: `"./bin/serve" --port 3` → serve, --port, 3. */
function words(command: string): string[] {
	return command
		.replace(/["']/g, ' ')
		.split(/[\s;&|()]+/)
		.filter(Boolean)
		.map((word) => word.replace(/^.*[\\/]/, '').replace(/\.(cmd|exe|bat)$/i, ''));
}

function underPath(path: string, roots: string[]): boolean {
	const a = normalize(path).replace(/[\\/]+$/, '').toLowerCase();
	return roots.some((root) => {
		const b = normalize(root).replace(/[\\/]+$/, '').toLowerCase();
		return a === b || a.startsWith(`${b}/`) || a.startsWith(`${b}\\`);
	});
}

class AgentProcessManager extends EventEmitter {
	private windows = new Map<string, ToolWindow>();
	private entries = new Map<string, Entry>();
	private stopping = new Set<string>();
	private liveness: ReturnType<typeof setInterval> | null = null;
	private claiming: Promise<void> = Promise.resolve();

	/** Restore what an earlier run of Clopen was watching, keeping what still runs. */
	async restore(): Promise<void> {
		this.sweepInbox(true);
		let rows: AgentProcessRow[] = [];
		try {
			rows = agentProcessQueries.all();
		} catch (error) {
			debug.warn('chat', 'Could not read remembered processes:', error);
			return;
		}
		if (rows.length === 0) return;
		const alive = await this.aliveKeys(rows.map((row) => row.pid));
		for (const row of rows) {
			if (alive.has(`${row.pid}:${Date.parse(row.startedAt)}`)) {
				this.entries.set(row.id, { row, status: 'running' });
			} else {
				agentProcessQueries.delete(row.id);
			}
		}
		if (this.entries.size > 0) {
			debug.log('chat', `Watching ${this.entries.size} process(es) AI kept running before the restart`);
			this.startLiveness();
			this.emit('changed');
		}
	}

	// ── Chat commands ──────────────────────────────────────────────────────

	/** A chat's shell command started. Only one that runs `clopen-detach` is remembered. */
	toolStarted(call: { chatSessionId: string; projectId: string; projectPath: string; toolUseId: string; command: string }): void {
		if (!call.command.includes(DETACH_COMMAND)) return;
		const projectPaths = call.projectPath ? [call.projectPath] : [];
		try {
			const real = call.projectPath ? realpathSync(call.projectPath) : '';
			if (real && real !== call.projectPath) projectPaths.push(real);
		} catch { /* gone or unreadable — the path as given is all there is */ }
		this.windows.set(call.toolUseId, {
			toolUseId: call.toolUseId,
			chatSessionId: call.chatSessionId,
			projectId: call.projectId,
			projectPaths,
			command: words(call.command),
			startedAt: Date.now(),
			endedAt: null
		});
	}

	/** A chat's shell command answered: claim what its `clopen-detach` registered. */
	toolEnded(toolUseId: string): void {
		const window = this.windows.get(toolUseId);
		if (!window || window.endedAt !== null) return;
		window.endedAt = Date.now();
		this.claim();
	}

	/** A turn ended or was stopped: every command it still had open ended with it. */
	endSession(chatSessionId: string): void {
		for (const window of this.windows.values()) {
			if (window.chatSessionId === chatSessionId && window.endedAt === null) this.toolEnded(window.toolUseId);
		}
	}

	/** Claims run one at a time: two commands ending together must not take the same file twice. */
	private claim(): void {
		this.claiming = this.claiming.then(() => this.claimInbox()).catch((error) => {
			debug.warn('chat', `Could not claim ${DETACH_COMMAND} registrations:`, error);
		});
	}

	/** The command a registration came from: run in its project, while the registration was made. */
	/**
	 * The chat command a registration came from: one that ran `clopen-detach`
	 * (only those are remembered) while it was made, in its project, whose
	 * command line names the program registered. The program, not the whole
	 * line: the shell has expanded `$PORT` in what was registered but not in
	 * what the engine reported. "While" allows for the engine's report arriving
	 * after the command already ran.
	 */
	private windowFor(registration: DetachRegistration): ToolWindow | null {
		const program = words(registration.command)[0];
		const matches = [...this.windows.values()].filter((window) =>
			registration.startedAt >= window.startedAt - WINDOW_SLACK_BEFORE_MS &&
			registration.startedAt <= (window.endedAt ?? Date.now()) + WINDOW_SLACK_AFTER_MS &&
			underPath(registration.cwd, window.projectPaths) &&
			!!program && window.command.includes(program)
		);
		return matches.sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
	}

	private readRegistrations(): Array<{ file: string; registration: DetachRegistration | null; age: number }> {
		const dir = inboxDir();
		let names: string[] = [];
		try {
			names = readdirSync(dir).filter((name) => name.endsWith('.json'));
		} catch {
			return [];
		}
		return names.map((name) => {
			const file = join(dir, name);
			let registration: DetachRegistration | null = null;
			let age = 0;
			try {
				age = Date.now() - statSync(file).mtimeMs;
				registration = JSON.parse(readFileSync(file, 'utf8')) as DetachRegistration;
			} catch { /* unreadable: dropped below */ }
			return { file, registration, age };
		});
	}

	/** Forget registrations no command claimed (all of them at startup: no chat runs yet). */
	private sweepInbox(all = false): void {
		for (const { file, registration, age } of this.readRegistrations()) {
			if (all || !registration || age > UNCLAIMED_RETAIN_MS) rmSync(file, { force: true });
		}
		// At startup, exit records of processes no longer listed are leftovers.
		if (all) rmSync(join(detachDir(), 'exits'), { recursive: true, force: true });
	}

	private async claimInbox(): Promise<void> {
		const pending = this.readRegistrations();
		const claimed: Array<{ file: string; registration: DetachRegistration; window: ToolWindow }> = [];
		for (const { file, registration } of pending) {
			if (!registration) continue;
			const window = this.windowFor(registration);
			if (window) claimed.push({ file, registration, window });
		}
		this.sweepInbox();
		this.pruneWindows();
		if (claimed.length === 0) return;

		// The OS's own start time is what liveness compares against; a process
		// already gone (a command that failed at once) is listed as failed, its
		// log still readable.
		const pids = claimed.map((c) => c.registration.pid);
		const [processes, stdoutFiles] = await Promise.all([listProcesses(pids), readStdoutFiles(pids)]);
		const byPid = new Map(processes.map((p) => [p.pid, p]));
		for (const { file, registration, window } of claimed) {
			rmSync(file, { force: true });
			const process = byPid.get(registration.pid);
			const startedAt = process?.startedAt ?? registration.startedAt;
			const outputPath = registration.logPath ?? stdoutFiles.get(registration.pid) ?? null;
			const row: AgentProcessRow = {
				id: `proc:${registration.pid}:${startedAt}`,
				sessionId: window.chatSessionId,
				projectId: window.projectId,
				pid: registration.pid,
				startedAt: new Date(startedAt).toISOString(),
				title: registration.command,
				command: registration.command,
				toolUseId: window.toolUseId,
				outputPath: outputPath && (await isRegularFile(outputPath)) ? outputPath : null,
				detectedAt: new Date().toISOString()
			};
			if (!process) {
				const ended = recordedEnd(registration.pid, startedAt) ?? 'failed';
				debug.log('chat', `${DETACH_COMMAND}: ${row.title} [pid ${row.pid}] ended at once (${ended})`);
				this.entries.set(row.id, { row, status: ended, endedAt: new Date().toISOString() });
				continue;
			}
			debug.log('chat', `${DETACH_COMMAND}: ${row.title} [pid ${row.pid}] kept running for session ${row.sessionId}`);
			this.entries.set(row.id, { row, status: 'running' });
			try {
				agentProcessQueries.insert(row);
			} catch (error) {
				debug.warn('chat', 'Could not remember kept process:', error);
			}
		}
		this.startLiveness();
		this.emit('changed');
	}

	private pruneWindows(): void {
		const now = Date.now();
		for (const [id, window] of this.windows) {
			if (window.endedAt !== null && now - window.endedAt > UNCLAIMED_RETAIN_MS) this.windows.delete(id);
		}
	}

	// ── Watching ───────────────────────────────────────────────────────────

	private async aliveKeys(pids: number[]): Promise<Set<string>> {
		if (pids.length === 0) return new Set();
		const processes: ProcInfo[] = await listProcesses(pids);
		return new Set(processes.map(processKey));
	}

	private startLiveness(): void {
		if (this.liveness) return;
		this.liveness = setInterval(() => void this.checkLiveness(), LIVENESS_MS);
	}

	private async checkLiveness(): Promise<void> {
		const running = [...this.entries.values()].filter((entry) => entry.status === 'running');
		const now = Date.now();
		let changed = false;
		if (running.length > 0) {
			const alive = await this.aliveKeys(running.map((entry) => entry.row.pid));
			for (const entry of running) {
				if (alive.has(`${entry.row.pid}:${Date.parse(entry.row.startedAt)}`)) continue;
				const ended = this.stopping.has(entry.row.id)
					? 'stopped'
					: recordedEnd(entry.row.pid, Date.parse(entry.row.startedAt)) ?? 'completed';
				this.markEnded(entry, ended);
				changed = true;
			}
		}
		for (const [id, entry] of this.entries) {
			if (entry.endedAt && now - Date.parse(entry.endedAt) > ENDED_RETAIN_MS) {
				this.entries.delete(id);
				changed = true;
			}
		}
		if (this.entries.size === 0 && this.liveness) {
			clearInterval(this.liveness);
			this.liveness = null;
		}
		if (changed) this.emit('changed');
	}

	private markEnded(entry: Entry, status: 'completed' | 'stopped' | 'failed'): void {
		entry.status = status;
		entry.endedAt = new Date().toISOString();
		this.stopping.delete(entry.row.id);
		try {
			agentProcessQueries.delete(entry.row.id);
		} catch (error) {
			debug.warn('chat', 'Could not forget agent process:', error);
		}
	}

	// ── Queries & actions ──────────────────────────────────────────────────

	/**
	 * What an engine should know before it starts anything: the processes
	 * still running in this project — from any chat, since two dev servers of
	 * one project fight over the same port — and the ones of this chat that
	 * failed lately, with their logs, so a crash is seen on the next turn
	 * rather than guessed at. Empty when there is nothing to say.
	 */
	promptLines(projectId: string, chatSessionId: string, now = Date.now()): string[] {
		const ago = (iso: string) => {
			const minutes = Math.round((now - Date.parse(iso)) / 60_000);
			return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
		};
		const describe = (row: AgentProcessRow) =>
			`${row.title} — pid ${row.pid}${row.outputPath ? `, output ${row.outputPath}` : ''}`;
		const running: string[] = [];
		const failed: string[] = [];
		for (const { row, status, endedAt } of this.entries.values()) {
			if (row.projectId !== projectId) continue;
			if (status === 'running') {
				running.push(`- ${describe(row)}, started ${ago(row.startedAt)}${row.sessionId === chatSessionId ? '' : ' (from another chat)'}`);
			} else if (status === 'failed' && row.sessionId === chatSessionId && endedAt) {
				failed.push(`- ${describe(row)}, failed ${ago(endedAt)}`);
			}
		}
		const lines: string[] = [];
		if (running.length > 0) {
			const stop = platform() === 'win32' ? 'taskkill /PID <pid> /T /F' : 'kill <pid>';
			lines.push(
				`Already running in this project through ${DETACH_COMMAND} — use it rather than starting a second copy, ` +
					`which would fail on the same port; to restart one, stop it first with \`${stop}\` (that ends everything it started):`,
				...running.slice(0, 10)
			);
		}
		if (failed.length > 0) {
			lines.push(`Ended with an error (its output says why):`, ...failed.slice(0, 5));
		}
		return lines;
	}

	/** Every listed process of a project (all projects when omitted). */
	list(projectId?: string): AgentProcess[] {
		const list: AgentProcess[] = [];
		for (const { row, status, endedAt } of this.entries.values()) {
			if (projectId && row.projectId !== projectId) continue;
			list.push({
				id: row.id,
				chatSessionId: row.sessionId,
				projectId: row.projectId,
				kind: 'shell',
				origin: 'kept',
				title: row.title,
				command: row.title,
				...(row.toolUseId && { toolUseId: row.toolUseId }),
				startedAt: row.startedAt,
				canReadOutput: !!row.outputPath,
				canStop: true,
				status,
				...(endedAt && { endedAt })
			});
		}
		return list;
	}

	/**
	 * A process of the project, whichever of its chats started it: every chat
	 * of the project lists what runs there (a dev server serves them all), so
	 * any of them may read or stop it.
	 */
	private entryOf(projectId: string, id: string): Entry | null {
		const entry = this.entries.get(id);
		return entry && entry.row.projectId === projectId ? entry : null;
	}

	async readOutput(projectId: string, id: string): Promise<BackgroundTaskOutput | null> {
		const entry = this.entryOf(projectId, id);
		if (!entry?.row.outputPath) return null;
		// A local file: read more than an engine keeps (Claude holds 8 KiB).
		return readTail(entry.row.outputPath, 32 * 1024);
	}

	async stop(projectId: string, id: string): Promise<boolean> {
		const entry = this.entryOf(projectId, id);
		if (!entry || entry.status !== 'running') return false;
		// The pid must still be the process we listed, not a recycled one.
		const alive = await this.aliveKeys([entry.row.pid]);
		if (!alive.has(`${entry.row.pid}:${Date.parse(entry.row.startedAt)}`)) {
			this.markEnded(entry, 'completed');
			this.emit('changed');
			return false;
		}
		this.stopping.add(id);
		debug.log('chat', `Stopping process AI kept running: ${entry.row.title} [pid ${entry.row.pid}]`);
		const result = await killProcessTree(entry.row.pid, runner, platform());
		if (result.ok) {
			recordedEnd(entry.row.pid, Date.parse(entry.row.startedAt));
			this.markEnded(entry, 'stopped');
			this.emit('changed');
			return true;
		}
		this.stopping.delete(id);
		debug.warn('chat', `Could not stop pid ${entry.row.pid}: ${result.error}`);
		return false;
	}
}

export const agentProcesses = new AgentProcessManager();

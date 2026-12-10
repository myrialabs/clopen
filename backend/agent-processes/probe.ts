/**
 * Reading this machine's processes, for the ones AI kept running.
 *
 * | Fact                 | Linux                  | macOS                 | Windows              |
 * |----------------------|------------------------|-----------------------|----------------------|
 * | pid, parent, start   | ps                     | ps                    | CIM Win32_Process    |
 * | where stdout goes    | /proc/<pid>/fd/1       | lsof -d 1             | —                    |
 *
 * Start times identify a process across checks (a recycled pid has another);
 * the stdout target finds the log a command redirected its output to. Every
 * probe answers "unknown" rather than failing.
 */

import { readlink, stat } from 'node:fs/promises';
import { LocalCommandRunner, localPlatform, type ProbePlatform } from '../host/runner';
import { parseLsofCwd, parseWindowsProcesses } from '../ports/processes';
import { debug } from '$shared/utils/logger';

export interface ProcInfo {
	pid: number;
	parentPid: number | null;
	/** Epoch ms; null when unreadable. Unix reports whole seconds. */
	startedAt: number | null;
	command: string;
}

const runner = new LocalCommandRunner();
const LOOKUP_BATCH = 200;

export function platform(): ProbePlatform {
	return localPlatform();
}

const MONTHS: Record<string, number> = {
	Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11
};

/**
 * lstart's five tokens ("Tue Aug 25 08:24:48 2026") as epoch ms. `ps` runs
 * with TZ=UTC so they are UTC: comparing them with Date.now() then holds
 * whatever time zone this process (or a test runner) has set for itself.
 */
export function parseUtcStart(tokens: string[]): number | null {
	if (tokens.length !== 5) return null;
	const [, month, day, time, year] = tokens;
	const monthIndex = MONTHS[month];
	const clock = time.match(/^(\d{2}):(\d{2}):(\d{2})$/);
	const dayNumber = Number.parseInt(day, 10);
	const yearNumber = Number.parseInt(year, 10);
	if (monthIndex === undefined || !clock || !Number.isFinite(dayNumber) || !Number.isFinite(yearNumber)) return null;
	return Date.UTC(yearNumber, monthIndex, dayNumber, Number(clock[1]), Number(clock[2]), Number(clock[3]));
}

/** `ps -o pid=,ppid=,lstart=,args=` rows, run with TZ=UTC. */
export function parsePsRows(stdout: string): ProcInfo[] {
	const processes: ProcInfo[] = [];
	for (const line of stdout.split('\n')) {
		const tokens = line.trim().split(/\s+/);
		if (tokens.length < 8) continue;
		const pid = Number.parseInt(tokens[0], 10);
		if (!Number.isFinite(pid)) continue;
		const parentPid = Number.parseInt(tokens[1], 10);
		processes.push({
			pid,
			parentPid: Number.isFinite(parentPid) ? parentPid : null,
			startedAt: parseUtcStart(tokens.slice(2, 7)),
			command: tokens.slice(7).join(' ')
		});
	}
	return processes;
}

/** Every process on this machine, or the given pids only. */
export async function listProcesses(pids?: number[]): Promise<ProcInfo[]> {
	const os = platform();
	try {
		if (os === 'win32') {
			const filter = pids && pids.length > 0 ? `-Filter "${pids.map((pid) => `ProcessId=${pid}`).join(' or ')}"` : '';
			// CreationDate as ISO UTC: the default rendering follows the user's locale.
			const script =
				`Get-CimInstance Win32_Process ${filter} | ` +
				'Select-Object ProcessId,ParentProcessId,Name,CommandLine,' +
				"@{n='CreationDate';e={$_.CreationDate.ToUniversalTime().ToString('o')}} | Format-List";
			const result = await runner.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', script]);
			return parseWindowsProcesses(result.stdout).map((process) => ({
				pid: process.pid,
				parentPid: process.parentPid,
				startedAt: process.startedAt ? Date.parse(process.startedAt) : null,
				command: process.command
			}));
		}
		const selector = pids && pids.length > 0 ? ['-p', pids.join(',')] : [os === 'darwin' ? '-ax' : '-e'];
		const result = await runner.run(['env', 'LC_ALL=C', 'TZ=UTC', 'ps', ...selector, '-o', 'pid=,ppid=,lstart=,args=']);
		return parsePsRows(result.stdout);
	} catch (error) {
		debug.log('chat', 'Process listing failed:', error);
		return [];
	}
}

/** The regular file each pid's standard output goes to, where readable (Unix). */
export async function readStdoutFiles(pids: number[]): Promise<Map<number, string>> {
	const os = platform();
	const files = new Map<number, string>();
	if (pids.length === 0 || os === 'win32') return files;
	let targets = new Map<number, string>();
	if (os === 'linux') {
		await Promise.all(pids.map(async (pid) => {
			try { targets.set(pid, await readlink(`/proc/${pid}/fd/1`)); } catch { /* not ours to read */ }
		}));
	} else {
		try {
			const result = await runner.run(['lsof', '-a', '-d', '1', '-Fn', '-p', pids.slice(0, LOOKUP_BATCH).join(',')]);
			targets = parseLsofCwd(result.stdout);
		} catch { /* unreadable */ }
	}
	await Promise.all([...targets].map(async ([pid, path]) => {
		if (await isRegularFile(path)) files.set(pid, path);
	}));
	return files;
}

export async function isRegularFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

/** The last `bytes` of a file, decoded as text. */
export async function readTail(path: string, bytes = 8192): Promise<{ output: string; truncated: boolean } | null> {
	try {
		const file = Bun.file(path);
		const size = file.size;
		const start = Math.max(0, size - bytes);
		const output = await file.slice(start, size).text();
		// A cut through a multi-byte character or a line: start at the next line.
		return { output: start > 0 ? output.slice(output.indexOf('\n') + 1) : output, truncated: start > 0 };
	} catch {
		return null;
	}
}

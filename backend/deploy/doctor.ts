/**
 * `clopen doctor` and Settings → Machine → Health: is this Clopen set up to
 * work, and if not, what to do — in sentences a person who did not write the
 * deploy can act on.
 *
 * The same checks run in two places. The CLI runs them beside a server that
 * may or may not be running; the server runs them on itself for the UI. The
 * difference is only in what is passed in (DoctorTarget).
 *
 * Every check answers fast and never changes anything. Network checks reach
 * the public address from this machine, so a network that cannot reach
 * itself (no hairpin NAT) reads as a warning, not a verdict. The one slow
 * answer is macOS explaining why it did not load the service (a few
 * seconds), asked only when it did not.
 */

import { existsSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { resolveBinary } from '$backend/utils/cli';
import { chromeLinuxLibrariesCommand, getChromeExecutablePath, missingChromeLibraries } from '$backend/engine/install-recipes';
import { detectInstallMethod, inContainer, updateInstallBlocker } from '$backend/update/install-method';
import { runningAsService, serviceManager, serviceManagerName, serviceProblem, serviceState } from './service';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info';

export interface DoctorCheck {
	id: string;
	status: CheckStatus;
	title: string;
	detail: string;
	/** What to do. `backticks` mark a command or a place in the UI. */
	fix?: string;
}

export interface DoctorTarget {
	dataDir: string;
	port: number;
	/** The address it listens on, or would. */
	host: string;
	/** Whether a server is up on that data — checks about reaching it need one. */
	running: boolean;
	/** The checks run inside that server (the UI asked). */
	inServer: boolean;
	/** Public addresses it is known by: the configured one, a tunnel's. */
	publicUrls: string[];
	/** A tunnel was asked for; with no address yet, it is still opening. */
	tunnelRequested: boolean;
	version: string;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const MIN_BUN = '>=1.2.12';
const GB = 1024 ** 3;

function formatGb(bytes: number): string {
	const gb = bytes / GB;
	return gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
}

function isRoot(): boolean {
	return typeof process.getuid === 'function' && process.getuid() === 0;
}

/** Whether something else already listens on the port Clopen would take. */
async function portTaken(port: number, host: string): Promise<boolean> {
	try {
		const server = Bun.listen({ hostname: LOCAL_HOSTS.has(host) ? '127.0.0.1' : host === '0.0.0.0' ? '0.0.0.0' : host, port, socket: { data() {} } });
		server.stop(true);
		return false;
	} catch {
		return true;
	}
}

async function checkServer(target: DoctorTarget): Promise<DoctorCheck> {
	if (target.running) {
		return { id: 'server', status: 'ok', title: 'Clopen is running', detail: `v${target.version} on port ${target.port}` };
	}
	if (await portTaken(target.port, target.host)) {
		return {
			id: 'server', status: 'fail', title: `Port ${target.port} is taken`,
			detail: 'Another program listens on it, so Clopen cannot start there.',
			fix: `Start on another port: \`clopen --port ${target.port + 1}\``
		};
	}
	return { id: 'server', status: 'info', title: 'Clopen is not running', detail: `Port ${target.port} is free.`, fix: 'Start it: `clopen`' };
}

function checkAccess(target: DoctorTarget): DoctorCheck {
	const https = target.publicUrls.filter((url) => url.startsWith('https://'));
	const httpOnly = target.publicUrls.filter((url) => url.startsWith('http://'));
	if (https.length > 0) {
		return { id: 'access', status: 'ok', title: 'Other devices use https', detail: https.join(', ') };
	}
	if (httpOnly.length > 0) {
		return {
			id: 'access', status: 'warn', title: 'The public address is plain http',
			detail: `${httpOnly.join(', ')} — browsers on other devices won't get in: Clopen opens only over https or on localhost.`,
			fix: 'Use an https address: a domain with https in front (Caddy, your platform), or `clopen --tunnel`'
		};
	}
	if (target.running && target.tunnelRequested) {
		return {
			id: 'access', status: 'info', title: 'The https address is on its way',
			detail: 'The tunnel is opening — the first time, it downloads cloudflared.',
			fix: 'Check again in a minute: `clopen status`. Nothing after a few minutes? `clopen logs`'
		};
	}
	if (LOCAL_HOSTS.has(target.host)) {
		return {
			id: 'access', status: 'info', title: 'Only this computer can open Clopen',
			detail: `It listens on ${target.host}.`,
			fix: 'For other devices: `clopen --tunnel`, or a domain — see the deploy guide'
		};
	}
	if (inContainer()) {
		return {
			id: 'access', status: 'info', title: 'Open on the container\'s port',
			detail: 'Other devices need https in front: Clopen opens only over https or on localhost.',
			fix: 'Give it a domain on your platform, or set `CLOPEN_TUNNEL=1`'
		};
	}
	return {
		id: 'access', status: 'warn', title: 'Open to the network over plain http',
		detail: 'Browsers on other devices won\'t get in: Clopen opens only over https or on localhost.',
		fix: 'Put a domain with https in front (Caddy), or start with `clopen --tunnel`'
	};
}

/** Does the public address answer, and does its proxy carry WebSockets? */
async function checkPublicUrl(url: string): Promise<DoctorCheck[]> {
	const id = `public:${url}`;
	try {
		const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(8000), redirect: 'manual' });
		const body = response.ok ? await response.json().catch(() => null) as { status?: string } | null : null;
		if (body?.status !== 'ok') {
			return [{
				id, status: 'fail', title: `${url} doesn't reach Clopen`,
				detail: `It answered ${response.status}${response.ok ? ', but not as Clopen' : ''}.`,
				fix: 'Check that the domain points to this server and the proxy forwards to Clopen\'s port'
			}];
		}
	} catch (error) {
		return [{
			id, status: 'warn', title: `${url} doesn't answer from here`,
			detail: error instanceof Error ? error.message : String(error),
			fix: 'Open it in your browser. If that fails too, check the domain\'s DNS and your proxy'
		}];
	}

	const socketUrl = `${url.replace(/^http/, 'ws')}/ws`;
	const upgraded = await new Promise<boolean>((resolve) => {
		let settled = false;
		const done = (value: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				socket.close();
			} catch {
				// Never opened.
			}
			resolve(value);
		};
		const socket = new WebSocket(socketUrl);
		const timer = setTimeout(() => done(false), 8000);
		socket.onopen = () => done(true);
		socket.onerror = () => done(false);
		socket.onclose = () => done(false);
	});
	if (!upgraded) {
		return [{
			id, status: 'fail', title: `${url} doesn't pass WebSockets`,
			detail: 'Clopen would load, then never connect.',
			fix: 'Let the proxy upgrade connections — nginx: `proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`'
		}];
	}
	return [{ id, status: 'ok', title: `${url} works`, detail: 'Answers, and carries WebSockets.' }];
}

function checkDataFolder(dataDir: string): DoctorCheck {
	const probe = join(dataDir, `.doctor-${process.pid}`);
	try {
		writeFileSync(probe, '');
		rmSync(probe, { force: true });
	} catch (error) {
		return {
			id: 'data', status: 'fail', title: 'The data folder isn\'t writable',
			detail: `${dataDir}: ${(error as NodeJS.ErrnoException).code ?? error}`,
			fix: isRoot() ? 'Give it to the user Clopen runs as: `chown -R <user> <folder>`' : `Make ${dataDir} writable by ${process.env.USER ?? 'this user'}, or choose another with \`--data-dir\``
		};
	}
	try {
		const stats = statfsSync(dataDir);
		const free = Number(stats.bavail) * Number(stats.bsize);
		if (free < GB) {
			return { id: 'data', status: 'fail', title: 'Almost no disk space left', detail: `${formatGb(free)} free at ${dataDir}.`, fix: 'Free some space: `Settings → Storage` shows what Clopen keeps' };
		}
		if (free < 5 * GB) {
			return { id: 'data', status: 'warn', title: 'Disk space is low', detail: `${formatGb(free)} free at ${dataDir}.`, fix: 'Agents, Chrome and projects need room: `Settings → Storage` shows what Clopen keeps' };
		}
		return { id: 'data', status: 'ok', title: 'Data folder', detail: `${dataDir} — ${formatGb(free)} free` };
	} catch {
		return { id: 'data', status: 'ok', title: 'Data folder', detail: dataDir };
	}
}

/** RAM this process may use: a container's limit when it has one, else the machine's. */
function memoryLimit(): number {
	const total = totalmem();
	for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
		try {
			const value = Number(readFileSync(file, 'utf-8').trim());
			if (Number.isFinite(value) && value > 0 && value < total) return value;
		} catch {
			// No such controller here.
		}
	}
	return total;
}

function swapBytes(): number | null {
	try {
		const match = /^SwapTotal:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf-8'));
		return match ? Number(match[1]) * 1024 : null;
	} catch {
		return null;
	}
}

function checkMemory(): DoctorCheck {
	const memory = memoryLimit();
	const swap = swapBytes();
	const label = `${formatGb(memory)} memory${swap !== null ? `, ${formatGb(swap)} swap` : ''}`;
	if (memory >= 2 * GB || (swap ?? 0) >= GB) return { id: 'memory', status: 'ok', title: 'Memory', detail: label };
	return {
		id: 'memory', status: 'warn', title: 'Memory is tight',
		detail: `${label}. Agents and the browser preview need about 2 GB; with less, installs and chats get killed.`,
		fix: inContainer()
			? 'Raise the container\'s memory limit to 2 GB or more'
			: 'Add swap: `sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile`'
	};
}

function checkUser(): DoctorCheck | null {
	if (process.platform === 'win32') return null;
	if (!isRoot()) return { id: 'user', status: 'ok', title: 'Runs as a regular user', detail: process.env.USER ?? `uid ${process.getuid?.()}` };
	if (inContainer()) return { id: 'user', status: 'info', title: 'Runs as root in its container', detail: 'The official image runs Clopen as a regular user — see the deploy guide to move to it.' };
	return {
		id: 'user', status: 'warn', title: 'Runs as root',
		detail: 'Agents run commands as the user Clopen runs as — as root, they can change anything on this machine.',
		fix: 'Run it as a regular user. The installer sets that up: see the deploy guide'
	};
}

function checkBun(): DoctorCheck {
	if (Bun.semver.satisfies(Bun.version, MIN_BUN)) return { id: 'bun', status: 'ok', title: 'Bun', detail: `v${Bun.version}` };
	return {
		id: 'bun', status: 'fail', title: 'Bun is too old', detail: `v${Bun.version}; Clopen needs ${MIN_BUN.slice(2)} or newer.`,
		fix: inContainer() ? 'Use a newer image' : 'Update it: `bun upgrade`'
	};
}

function checkGit(): DoctorCheck {
	if (resolveBinary('git')) return { id: 'git', status: 'ok', title: 'Git', detail: 'Installed' };
	return { id: 'git', status: 'warn', title: 'Git isn\'t installed', detail: 'Projects, source control and checkpoints need it.', fix: 'Install it from `Settings → Agents → Install`' };
}

async function checkChrome(): Promise<DoctorCheck> {
	const executable = getChromeExecutablePath();
	if (!executable) {
		return { id: 'chrome', status: 'info', title: 'Chrome isn\'t installed', detail: 'Only the browser preview needs it.', fix: 'Install it from `Settings → Agents → Install`' };
	}
	const missing = await missingChromeLibraries(executable);
	if (missing.length > 0) {
		return {
			id: 'chrome', status: 'fail', title: 'Chrome can\'t start',
			detail: `This system lacks libraries it needs: ${missing.join(', ')}.`,
			fix: `Add them: \`${chromeLinuxLibrariesCommand()}\``
		};
	}
	return { id: 'chrome', status: 'ok', title: 'Chrome', detail: 'Ready for the browser preview' };
}

function checkUpdates(): DoctorCheck {
	const method = detectInstallMethod();
	const blocker = updateInstallBlocker(method);
	if (!blocker) return { id: 'updates', status: 'ok', title: 'Updates', detail: 'Install from `Settings → Updates` or `clopen update`.' };
	return { id: 'updates', status: method === 'global' ? 'warn' : 'info', title: 'Updates', detail: blocker };
}

async function checkService(target: DoctorTarget): Promise<DoctorCheck | null> {
	if (inContainer() || detectInstallMethod() === 'managed') return null;
	const manager = serviceManager();
	if (!manager) return null;
	const state = serviceState();
	const name = serviceManagerName(manager);
	if (state.installed) {
		if (target.running && !state.running && !(target.inServer && runningAsService())) {
			return {
				id: 'service', status: 'warn', title: 'Two ways of starting Clopen',
				detail: `A ${name} service is installed, but this Clopen was started another way — the service can't start while it runs.`,
				fix: 'Stop this one, then: `clopen service status`'
			};
		}
		const problem = await serviceProblem(state);
		if (problem) return { id: 'service', status: 'warn', title: "Won't start on its own", detail: problem.detail, fix: problem.fix };
		return { id: 'service', status: 'ok', title: 'Starts on its own', detail: `${name} service${state.running ? ', running' : ''}` };
	}
	if (target.inServer && runningAsService()) return { id: 'service', status: 'ok', title: 'Starts on its own', detail: `Run by ${name}` };
	return {
		id: 'service', status: 'info', title: 'Stops with its terminal',
		detail: 'Closing the terminal or restarting the machine stops Clopen.',
		fix: 'Keep it running: `clopen service install`'
	};
}

/** Every check, in the order a person would fix them. */
export async function runDoctor(target: DoctorTarget): Promise<DoctorCheck[]> {
	const checks: (DoctorCheck | null)[] = [
		await checkServer(target),
		checkAccess(target)
	];
	if (target.running) {
		for (const url of target.publicUrls) checks.push(...await checkPublicUrl(url));
	}
	checks.push(
		existsSync(target.dataDir) ? checkDataFolder(target.dataDir) : { id: 'data', status: 'info', title: 'Data folder', detail: `${target.dataDir} — created on first start` },
		checkMemory(),
		checkUser(),
		checkBun(),
		checkGit(),
		await checkChrome(),
		checkUpdates(),
		await checkService(target)
	);
	return checks.filter((check): check is DoctorCheck => check !== null);
}

/**
 * `clopen service` — keep Clopen running: started with the machine, started
 * again after a crash, without a terminal left open.
 *
 * - Linux: a systemd unit. As root it is a system service running as the
 *   user given with --user (the VPS installer's `clopen` user); as anyone
 *   else it is that user's own service, kept running after they log out
 *   (lingering).
 * - macOS: a launchd agent for the signed-in user.
 * - Windows: not yet — the desktop app will cover it.
 *
 * The service runs the launcher (bin/clopen.ts) from where this Clopen is
 * installed. Updates replace those files in place, so the unit never needs
 * rewriting; restarting from the UI happens inside the launcher.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { FATAL_EXIT_CODE } from '$shared/utils/supervisor-protocol';

const PACKAGE_ROOT = resolve(import.meta.dir, '..', '..');
const LAUNCHER = join(PACKAGE_ROOT, 'bin', 'clopen.ts');
const NAME = 'clopen';
const LAUNCHD_LABEL = 'dev.myrialabs.clopen';

/** Settings a service carries, as the environment the launcher reads. */
export const SERVICE_ENV_KEYS = ['CLOPEN_PORT', 'CLOPEN_HOST', 'CLOPEN_DATA_DIR', 'CLOPEN_TUNNEL', 'CLOPEN_DEBUG'] as const;

export type ServiceManager = 'systemd' | 'launchd';

export interface ServiceState {
	/** What this machine would use, or null when there is nothing to use. */
	manager: ServiceManager | null;
	installed: boolean;
	running: boolean;
	/** The unit or plist file. */
	file: string | null;
	/** A system-wide service (root's), rather than one user's. */
	system: boolean;
}

export class ServiceError extends Error {}

function isRoot(): boolean {
	return typeof process.getuid === 'function' && process.getuid() === 0;
}

function run(cmd: string[]): { ok: boolean; out: string } {
	try {
		const proc = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
		return { ok: proc.exitCode === 0, out: `${proc.stdout.toString()}${proc.stderr.toString()}`.trim() };
	} catch (error) {
		return { ok: false, out: error instanceof Error ? error.message : String(error) };
	}
}

export function serviceManager(): ServiceManager | null {
	if (process.platform === 'darwin') return 'launchd';
	if (process.platform === 'linux' && existsSync('/run/systemd/system') && Bun.which('systemctl')) return 'systemd';
	return null;
}

const systemUnitPath = () => `/etc/systemd/system/${NAME}.service`;
const userUnitPath = () => join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config'), 'systemd', 'user', `${NAME}.service`);
const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);

/** Whether this process was started by a service manager (systemd sets INVOCATION_ID, launchd XPC_SERVICE_NAME). */
export function runningAsService(): boolean {
	return Boolean(process.env.INVOCATION_ID) || process.env.XPC_SERVICE_NAME === LAUNCHD_LABEL;
}

export function serviceState(): ServiceState {
	const manager = serviceManager();
	if (manager === 'launchd') {
		const file = plistPath();
		const installed = existsSync(file);
		const running = installed && /state = running/.test(run(['launchctl', 'print', `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]).out);
		return { manager, installed, running, file: installed ? file : null, system: false };
	}
	if (manager === 'systemd') {
		// A system service is what root installs and what the VPS installer sets up.
		if (existsSync(systemUnitPath())) {
			return { manager, installed: true, running: run(['systemctl', 'is-active', NAME]).out === 'active', file: systemUnitPath(), system: true };
		}
		if (!isRoot() && existsSync(userUnitPath())) {
			return { manager, installed: true, running: run(['systemctl', '--user', 'is-active', NAME]).out === 'active', file: userUnitPath(), system: false };
		}
	}
	return { manager, installed: false, running: false, file: null, system: false };
}

export interface InstallOptions {
	/** Root only: the user the system service runs as. */
	user?: string;
	/** CLOPEN_* settings for the service, from the command's flags and environment. */
	env: Partial<Record<(typeof SERVICE_ENV_KEYS)[number], string>>;
}

export interface Account {
	name: string;
	home: string;
	uid: number;
}

function lookupAccount(name: string): Account {
	const line = readFileSync('/etc/passwd', 'utf-8').split('\n').find((entry) => entry.split(':')[0] === name);
	if (!line) throw new ServiceError(`There is no user "${name}" on this machine.`);
	const fields = line.split(':');
	return { name, uid: Number(fields[2]), home: fields[5] };
}

function currentAccount(): Account {
	const info = userInfo();
	return { name: info.username, home: homedir(), uid: info.uid };
}

/** PATH for the service: the Bun running this, the account's own Bun, and the system's. */
function servicePath(home: string): string {
	const dirs = [dirname(process.execPath), join(home, '.bun', 'bin'), '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
	if (process.platform === 'darwin') dirs.splice(2, 0, '/opt/homebrew/bin');
	return [...new Set(dirs)].join(':');
}

function systemdQuote(value: string): string {
	return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function systemdUnit(account: Account, env: InstallOptions['env'], system: boolean): string {
	const environment = { HOME: account.home, PATH: servicePath(account.home), NODE_ENV: 'production', ...env };
	return [
		'# Written by `clopen service install`. Remove with `clopen service uninstall`.',
		'[Unit]',
		'Description=Clopen',
		'After=network-online.target',
		'Wants=network-online.target',
		'',
		'[Service]',
		'Type=simple',
		...(system ? [`User=${account.name}`] : []),
		`WorkingDirectory=${account.home}`,
		...Object.entries(environment).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`),
		`ExecStart=${systemdQuote(process.execPath)} ${systemdQuote(LAUNCHER)}`,
		// The launcher stops the server and what it started; give it the time.
		'KillMode=mixed',
		'TimeoutStopSec=30',
		'Restart=on-failure',
		'RestartSec=5',
		// Clopen's "cannot start as configured" (a newer database, a taken
		// port): starting again changes nothing.
		`RestartPreventExitStatus=${FATAL_EXIT_CODE}`,
		'',
		'[Install]',
		`WantedBy=${system ? 'multi-user.target' : 'default.target'}`,
		''
	].join('\n');
}

function xmlEscape(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function launchdPlist(account: Account, env: InstallOptions['env']): string {
	const environment = { HOME: account.home, PATH: servicePath(account.home), NODE_ENV: 'production', ...env };
	const logDir = join(env.CLOPEN_DATA_DIR || join(account.home, '.clopen'), 'logs');
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`clopen service install\`. Remove with \`clopen service uninstall\`. -->
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LAUNCHD_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${xmlEscape(process.execPath)}</string>
		<string>${xmlEscape(LAUNCHER)}</string>
	</array>
	<key>WorkingDirectory</key>
	<string>${xmlEscape(account.home)}</string>
	<key>EnvironmentVariables</key>
	<dict>
${Object.entries(environment).map(([key, value]) => `\t\t<key>${xmlEscape(key)}</key>\n\t\t<string>${xmlEscape(value)}</string>`).join('\n')}
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>StandardOutPath</key>
	<string>${xmlEscape(join(logDir, 'service.log'))}</string>
	<key>StandardErrorPath</key>
	<string>${xmlEscape(join(logDir, 'service.log'))}</string>
</dict>
</plist>
`;
}

function mustRun(cmd: string[], what: string): void {
	const result = run(cmd);
	if (!result.ok) throw new ServiceError(`${what} failed: ${result.out || `${cmd.join(' ')} exited with an error`}`);
}

/** Install and start the service. Returns what to tell the person. */
export function installService(options: InstallOptions): string[] {
	const manager = serviceManager();
	if (!manager) {
		throw new ServiceError(process.platform === 'win32'
			? 'Not on Windows yet. Keep Clopen running in a terminal, or use the desktop app when it ships.'
			: 'This system has no systemd. Start Clopen from your init system, or run it in tmux/screen.');
	}

	if (manager === 'launchd') {
		if (options.user) throw new ServiceError('--user is for Linux system services. On macOS the service runs as you.');
		const account = currentAccount();
		const file = plistPath();
		mkdirSync(dirname(file), { recursive: true });
		mkdirSync(join(options.env.CLOPEN_DATA_DIR || join(account.home, '.clopen'), 'logs'), { recursive: true });
		const domain = `gui/${account.uid}`;
		run(['launchctl', 'bootout', `${domain}/${LAUNCHD_LABEL}`]);
		writeFileSync(file, launchdPlist(account, options.env));
		mustRun(['launchctl', 'bootstrap', domain, file], 'Starting the service');
		return [`Clopen now starts when you sign in to this Mac (${file}).`];
	}

	const system = isRoot();
	if (!system && options.user) throw new ServiceError('--user needs root: sudo clopen service install --user <name>');
	const account = system ? lookupAccount(options.user || 'root') : currentAccount();
	const notes: string[] = [];

	if (system) {
		// The account runs these very files, so it must be able to read them.
		if (account.name !== 'root' && (LAUNCHER.startsWith('/root/') || process.execPath.startsWith('/root/'))) {
			throw new ServiceError(`Clopen is installed in root's home, which ${account.name} can't read. Install Bun and Clopen as ${account.name}, then run this from there.`);
		}
		writeFileSync(systemUnitPath(), systemdUnit(account, options.env, true));
		mustRun(['systemctl', 'daemon-reload'], 'Reloading systemd');
		mustRun(['systemctl', 'enable', '--now', NAME], 'Starting the service');
		notes.push(`Clopen now runs as a system service, as ${account.name} (${systemUnitPath()}).`);
		if (account.name === 'root') notes.push('It runs as root. A regular user is safer: sudo clopen service install --user <name>');
		return notes;
	}

	const file = userUnitPath();
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, systemdUnit(account, options.env, false));
	mustRun(['systemctl', '--user', 'daemon-reload'], 'Reloading systemd');
	mustRun(['systemctl', '--user', 'enable', '--now', NAME], 'Starting the service');
	notes.push(`Clopen now runs as your service (${file}).`);
	// Without lingering, a user's services stop when they log out — on a server, right after the ssh session ends.
	const linger = run(['loginctl', 'enable-linger', account.name]);
	if (!linger.ok) notes.push(`It stops when you log out until an admin runs: sudo loginctl enable-linger ${account.name}`);
	return notes;
}

/** Stop and remove the service. Returns what to tell the person. */
export function uninstallService(): string[] {
	const state = serviceState();
	if (!state.installed || !state.file) return ['No Clopen service is installed.'];
	if (state.manager === 'launchd') {
		run(['launchctl', 'bootout', `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]);
		rmSync(state.file, { force: true });
		return ['The service is removed. Clopen no longer starts on its own.'];
	}
	if (state.system && !isRoot()) throw new ServiceError('It is a system service: sudo clopen service uninstall');
	const ctl = state.system ? ['systemctl'] : ['systemctl', '--user'];
	run([...ctl, 'disable', '--now', NAME]);
	rmSync(state.file, { force: true });
	run([...ctl, 'daemon-reload']);
	return ['The service is removed. Clopen no longer starts on its own.'];
}

/** The service manager's own log for Clopen — for when it would not start at all. */
export function serviceLogCommand(state: ServiceState): string | null {
	if (state.manager !== 'systemd') return null;
	return state.system ? `journalctl -u ${NAME} -n 50` : `journalctl --user -u ${NAME} -n 50`;
}

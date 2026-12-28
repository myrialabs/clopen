/**
 * `clopen service` — keep Clopen running: started with the machine, started
 * again after a crash, without a terminal left open.
 *
 * - Linux: a systemd unit. As root it is a system service running as the
 *   user given with --user (the VPS installer's `clopen` user); as anyone
 *   else it is that user's own service, kept running after they log out
 *   (lingering).
 * - macOS: a launchd agent for the signed-in user.
 * - Windows: a "Clopen" shortcut in the user's Startup folder, starting the
 *   launcher with no window when they sign in.
 *
 * The service runs the launcher (bin/clopen.ts) from where this Clopen is
 * installed. Updates replace those files in place, so the unit never needs
 * rewriting; restarting from the UI happens inside the launcher.
 *
 * Installed is not the same as starting on its own: macOS (Login Items →
 * Allow in the Background) and Windows (Settings → Apps → Startup) let the
 * person turn a startup item off, and a disabled unit or a user service
 * without lingering never starts at boot. serviceProblem() says which, and
 * what to do about it.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { FATAL_EXIT_CODE } from '$shared/utils/supervisor-protocol';
import { pidExists, readRuntimeInfo } from '$shared/utils/runtime-info';

const PACKAGE_ROOT = resolve(import.meta.dir, '..', '..');
const LAUNCHER = join(PACKAGE_ROOT, 'bin', 'clopen.ts');
const NAME = 'clopen';
const LAUNCHD_LABEL = 'dev.myrialabs.clopen';
const WINDOWS_SHORTCUT = 'Clopen.lnk';
/** Set in the environment of a Clopen started by the Windows startup entry. */
const SERVICE_ENV = 'CLOPEN_SERVICE';

const MAC_LOGIN_ITEMS = 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension';
const WINDOWS_STARTUP_APPS = 'ms-settings:startupapps';
const MAC_BACKGROUND_ITEM = '“bun” by Jarred Sumner (the maker of Bun, which Clopen runs on)';

/** Settings a service carries, as the environment the launcher reads. */
export const SERVICE_ENV_KEYS = ['CLOPEN_PORT', 'CLOPEN_HOST', 'CLOPEN_DATA_DIR', 'CLOPEN_TUNNEL', 'CLOPEN_PROXY_HOPS', 'CLOPEN_TRUSTED_PROXIES', 'CLOPEN_DEBUG'] as const;

export type ServiceManager = 'systemd' | 'launchd' | 'startup';

export interface ServiceState {
	/** What this machine would use, or null when there is nothing to use. */
	manager: ServiceManager | null;
	installed: boolean;
	running: boolean;
	/** The unit, plist or shortcut file. */
	file: string | null;
	/** A system-wide service (root's), rather than one user's. */
	system: boolean;
	/**
	 * The manager will start it by itself: launchd has it loaded for this
	 * session, systemd has it enabled, Windows has its startup entry on.
	 */
	enabled: boolean;
	/** A systemd user service: started at boot and kept after logout (lingering). Null elsewhere. */
	lingering: boolean | null;
}

/** Why an installed service will not start on its own, and what to do. */
export interface ServiceProblem {
	detail: string;
	/** `backticks` mark a command. */
	fix: string;
	/** A settings page that has the switch, to open for the person. */
	settings?: string;
}

export interface InstallResult {
	notes: string[];
	/** A settings page to open: the switch that keeps it from starting is off. */
	settings?: string;
}

export class ServiceError extends Error {}

function isRoot(): boolean {
	return typeof process.getuid === 'function' && process.getuid() === 0;
}

function run(cmd: string[]): { ok: boolean; out: string } {
	try {
		const proc = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true });
		return { ok: proc.exitCode === 0, out: `${proc.stdout.toString()}${proc.stderr.toString()}`.trim() };
	} catch (error) {
		return { ok: false, out: error instanceof Error ? error.message : String(error) };
	}
}

export function serviceManager(): ServiceManager | null {
	if (process.platform === 'darwin') return 'launchd';
	if (process.platform === 'linux' && existsSync('/run/systemd/system') && Bun.which('systemctl')) return 'systemd';
	if (process.platform === 'win32' && windowsPowerShell()) return 'startup';
	return null;
}

/** How to name the manager to a person. */
export function serviceManagerName(manager: ServiceManager): string {
	return manager === 'startup' ? 'Windows startup' : manager;
}

const systemUnitPath = () => `/etc/systemd/system/${NAME}.service`;
const userUnitPath = () => join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config'), 'systemd', 'user', `${NAME}.service`);
const plistPath = () => join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
const lingerPath = (name: string) => `/var/lib/systemd/linger/${name}`;
const windowsScriptPath = () => join(process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local'), 'Clopen', 'service.ps1');
const windowsShortcutPath = () => join(process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', WINDOWS_SHORTCUT);
const WINDOWS_APPROVED_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder';

/**
 * Whether this process was started by a service manager (systemd sets
 * INVOCATION_ID, launchd XPC_SERVICE_NAME, the Windows startup entry
 * CLOPEN_SERVICE).
 */
export function runningAsService(): boolean {
	return Boolean(process.env.INVOCATION_ID) || process.env.XPC_SERVICE_NAME === LAUNCHD_LABEL || process.env[SERVICE_ENV] === '1';
}

/**
 * Whether `systemctl show -p MainPID -p Restart -p RestartPreventExitStatus`
 * says `pid` is the unit's main process and an exit with `code` is followed
 * by a restart.
 */
export function systemdRestartsMain(show: string, pid: number, code: number): boolean {
	const value = (key: string) => show.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1].trim() ?? '';
	if (Number(value('MainPID')) !== pid) return false;
	if (!['on-failure', 'always'].includes(value('Restart'))) return false;
	return !value('RestartPreventExitStatus').split(/\s+/).includes(String(code));
}

/** A plist that has launchd start the job again after any exit but 0 (launchdPlist writes it). */
export const LAUNCHD_RESTARTS_ON_FAILURE = /<key>SuccessfulExit<\/key>\s*<false\/>/;

/**
 * Whether `launcherPid` is the main process of Clopen's own service, set up to
 * be started again when it exits with `code` — so exiting is a restart.
 * Asked of the manager itself rather than read from the environment:
 * INVOCATION_ID is also set in a terminal that a desktop session started as a
 * systemd unit, and an exit nothing follows would leave Clopen stopped. The
 * Windows startup entry starts Clopen once, at sign-in, and never again.
 */
export function serviceRestartsLauncher(launcherPid: number, code: number): boolean {
	if (!(launcherPid > 0)) return false;
	const manager = serviceManager();
	if (manager === 'systemd') {
		return [[], ['--user']].some((scope) => {
			const show = run(['systemctl', ...scope, 'show', NAME, '-p', 'MainPID', '-p', 'Restart', '-p', 'RestartPreventExitStatus']);
			return show.ok && systemdRestartsMain(show.out, launcherPid, code);
		});
	}
	if (manager === 'launchd') {
		let plist = '';
		try {
			plist = readFileSync(plistPath(), 'utf-8');
		} catch {
			return false;
		}
		if (!LAUNCHD_RESTARTS_ON_FAILURE.test(plist)) return false;
		const printed = run(['launchctl', 'print', `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]);
		return printed.ok && new RegExp(`^\\s*pid = ${launcherPid}$`, 'm').test(printed.out);
	}
	return false;
}

export function serviceState(): ServiceState {
	const manager = serviceManager();
	const none: ServiceState = { manager, installed: false, running: false, file: null, system: false, enabled: false, lingering: null };
	if (manager === 'launchd') {
		const file = plistPath();
		if (!existsSync(file)) return none;
		const printed = run(['launchctl', 'print', `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`]);
		return { ...none, installed: true, file, enabled: printed.ok, running: printed.ok && /state = running/.test(printed.out) };
	}
	if (manager === 'systemd') {
		// A system service is what root installs and what the VPS installer sets up.
		if (existsSync(systemUnitPath())) {
			return {
				...none, installed: true, system: true, file: systemUnitPath(),
				running: run(['systemctl', 'is-active', NAME]).out === 'active',
				enabled: run(['systemctl', 'is-enabled', NAME]).out === 'enabled'
			};
		}
		if (!isRoot() && existsSync(userUnitPath())) {
			return {
				...none, installed: true, file: userUnitPath(),
				running: run(['systemctl', '--user', 'is-active', NAME]).out === 'active',
				enabled: run(['systemctl', '--user', 'is-enabled', NAME]).out === 'enabled',
				lingering: existsSync(lingerPath(currentAccount().name))
			};
		}
	}
	if (manager === 'startup') {
		const file = windowsShortcutPath();
		if (!existsSync(file)) return none;
		return { ...none, installed: true, file, running: windowsServiceRunning() !== null, enabled: !windowsStartupDisabled() };
	}
	return none;
}

/**
 * Why the installed service will not start on its own, or null when it
 * will. On macOS this may ask Background Task Management, which takes a few
 * seconds — only when launchd does not have the agent.
 */
export async function serviceProblem(state: ServiceState): Promise<ServiceProblem | null> {
	if (!state.installed) return null;
	if (state.manager === 'launchd' && !state.enabled) {
		const blocked = await launchdBlocked();
		if (blocked) {
			return {
				detail: `macOS keeps it from starting: ${MAC_BACKGROUND_ITEM} is turned off in System Settings → General → Login Items & Extensions → Allow in the Background.`,
				fix: 'Turn it on there, then: `clopen service install`',
				settings: MAC_LOGIN_ITEMS
			};
		}
		return {
			detail: 'It is installed, but macOS has not loaded it, so it will not start on its own.',
			fix: blocked === null
				? `If ${MAC_BACKGROUND_ITEM} is off in System Settings → General → Login Items & Extensions → Allow in the Background, turn it on. Then: \`clopen service install\``
				: 'Load it again: `clopen service install`',
			settings: blocked === null ? MAC_LOGIN_ITEMS : undefined
		};
	}
	if (state.manager === 'systemd' && !state.enabled) {
		return {
			detail: 'The service is disabled, so it will not start with the machine.',
			fix: state.system ? `\`sudo systemctl enable --now ${NAME}\`` : `\`systemctl --user enable --now ${NAME}\``
		};
	}
	if (state.manager === 'systemd' && state.lingering === false) {
		const name = currentAccount().name;
		return {
			detail: 'It starts only once you sign in and stops when you sign out — not with the machine.',
			fix: `\`sudo loginctl enable-linger ${name}\``
		};
	}
	if (state.manager === 'startup' && !state.enabled) {
		return {
			detail: 'Windows keeps it from starting: “Clopen” is turned off in Settings → Apps → Startup.',
			fix: 'Turn it on there. It starts at your next sign-in.',
			settings: WINDOWS_STARTUP_APPS
		};
	}
	return null;
}

/** Open the settings page a problem points at. False when this machine can't. */
export function openServiceSettings(settings: string): boolean {
	const command = process.platform === 'win32' ? ['cmd', '/c', 'start', '', settings] : ['open', settings];
	return run(command).ok;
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

/**
 * Whether macOS Background Task Management has the agent turned off
 * (System Settings → Login Items & Extensions → Allow in the Background).
 * Null when it can't tell: `sfltool dumpbtm` is undocumented and older
 * macOS wants root for it.
 */
async function launchdBlocked(): Promise<boolean | null> {
	try {
		const proc = Bun.spawn(['sfltool', 'dumpbtm'], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore', timeout: 15_000 });
		const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		if (code !== 0) return null;
		return btmDisallowed(out, process.getuid?.() ?? 0);
	} catch {
		return null;
	}
}

/** Read Clopen's agent out of `sfltool dumpbtm`: true when turned off, null when not listed for this user. */
export function btmDisallowed(dump: string, uid: number): boolean | null {
	const section = dump.split(/^\s*Records for UID /m).find((part) => part.startsWith(`${uid} `));
	if (!section) return null;
	const identifier = new RegExp(`^\\s*Identifier:\\s*\\d+\\.${LAUNCHD_LABEL.replace(/\./g, '\\.')}\\s*$`, 'm');
	const record = section.split(/^\s*#\d+:\s*$/m).find((part) => identifier.test(part));
	const disposition = record?.match(/^\s*Disposition:\s*\[([^\]]*)\]/m);
	if (!disposition) return null;
	return disposition[1].split(',').map((flag) => flag.trim()).includes('disallowed');
}

function powerShellQuote(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function windowsPowerShell(): string | null {
	return Bun.which('powershell') ?? Bun.which('powershell.exe');
}

/** What the Startup shortcut runs: the launcher, with the service's settings, no window. */
export function windowsServiceScript(account: Account, env: InstallOptions['env'], bun = process.execPath, launcher = LAUNCHER): string {
	const environment: Record<string, string> = { NODE_ENV: 'production', [SERVICE_ENV]: '1', ...env };
	return [
		'# Written by `clopen service install`. Remove with `clopen service uninstall`.',
		...Object.entries(environment).map(([key, value]) => `$env:${key} = ${powerShellQuote(value)}`),
		`Start-Process -FilePath ${powerShellQuote(bun)} -ArgumentList ${powerShellQuote(`"${launcher}"`)} -WorkingDirectory ${powerShellQuote(account.home)} -WindowStyle Hidden`,
		''
	].join('\r\n');
}

/** How PowerShell runs the script: no profile, no window, not stopped by the script policy. */
const WINDOWS_SCRIPT_FLAGS = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File'];

/** The arguments the shortcut gives PowerShell, as one command-line string. */
export function windowsScriptArguments(script: string): string {
	return `${WINDOWS_SCRIPT_FLAGS.join(' ')} "${script}"`;
}

/** Whether "Clopen" is turned off in Settings → Apps → Startup (Task Manager → Startup apps). */
export function windowsStartupDisabled(): boolean {
	const result = run(['reg', 'query', WINDOWS_APPROVED_KEY, '/v', WINDOWS_SHORTCUT]);
	return result.ok && startupApprovedDisabled(result.out);
}

/** The StartupApproved value's first byte is even when the item is on (02, 06) and odd when off (03, 07). */
export function startupApprovedDisabled(regQueryOutput: string): boolean {
	const match = regQueryOutput.match(/REG_BINARY\s+([0-9A-Fa-f]{2})/);
	return match ? (parseInt(match[1], 16) & 1) === 1 : false;
}

/** The data directory the Windows startup script gives Clopen. */
function windowsServiceDataDir(): string {
	try {
		const match = readFileSync(windowsScriptPath(), 'utf-8').match(/^\$env:CLOPEN_DATA_DIR = '((?:[^']|'')*)'/m);
		if (match) return match[1].replace(/''/g, "'");
	} catch {
		// No script: the default data directory.
	}
	return join(homedir(), '.clopen');
}

/** The Clopen the startup entry started, when it is running. */
function windowsServiceRunning(): { root: number } | null {
	const info = readRuntimeInfo(windowsServiceDataDir());
	if (!info?.service) return null;
	// The process at the top: the launcher, or the supervisor under an older one.
	const root = info.launcherPid ?? info.supervisorPid ?? info.pid;
	return pidExists(root) ? { root } : null;
}

/** Stop the Clopen the startup entry started: its launcher and everything under it. */
function stopWindowsService(): void {
	const running = windowsServiceRunning();
	if (running) run(['taskkill', '/F', '/T', '/PID', String(running.root)]);
}

function mustRun(cmd: string[], what: string): void {
	const result = run(cmd);
	if (!result.ok) throw new ServiceError(`${what} failed: ${result.out || `${cmd.join(' ')} exited with an error`}`);
}

/** Install and start the service. Returns what to tell the person. */
export async function installService(options: InstallOptions): Promise<InstallResult> {
	const manager = serviceManager();
	if (!manager) {
		throw new ServiceError(process.platform === 'win32'
			? 'Windows PowerShell was not found, and it is what starts Clopen when you sign in.'
			: 'This system has no systemd. Start Clopen from your init system, or run it in tmux/screen.');
	}
	if (manager === 'launchd') return installLaunchd(options);
	if (manager === 'startup') return installWindows(options);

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
		return { notes };
	}

	const file = userUnitPath();
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, systemdUnit(account, options.env, false));
	mustRun(['systemctl', '--user', 'daemon-reload'], 'Reloading systemd');
	mustRun(['systemctl', '--user', 'enable', '--now', NAME], 'Starting the service');
	notes.push(`Clopen now runs as your service (${file}).`);
	// Without lingering, a user's services stop when they log out — on a server, right after the ssh session ends.
	const linger = run(['loginctl', 'enable-linger', account.name]);
	if (!linger.ok) notes.push(`It starts only once you sign in, and stops when you sign out, until an admin runs: sudo loginctl enable-linger ${account.name}`);
	return { notes };
}

async function installLaunchd(options: InstallOptions): Promise<InstallResult> {
	if (options.user) throw new ServiceError('--user is for Linux system services. On macOS the service runs as you.');
	const account = currentAccount();
	const file = plistPath();
	mkdirSync(dirname(file), { recursive: true });
	mkdirSync(join(options.env.CLOPEN_DATA_DIR || join(account.home, '.clopen'), 'logs'), { recursive: true });
	const domain = `gui/${account.uid}`;
	run(['launchctl', 'bootout', `${domain}/${LAUNCHD_LABEL}`]);
	writeFileSync(file, launchdPlist(account, options.env));
	const bootstrap = run(['launchctl', 'bootstrap', domain, file]);
	// Asked after loading: it may be what kept the load from working.
	const blocked = await launchdBlocked();
	const turnOn = `${MAC_BACKGROUND_ITEM} is turned off in System Settings → General → Login Items & Extensions → Allow in the Background. Turn it on, then run this again.`;
	if (!bootstrap.ok) {
		if (blocked) throw new ServiceError(`macOS kept Clopen from starting: ${turnOn}`);
		throw new ServiceError(`Starting the service failed: ${bootstrap.out || 'launchctl bootstrap exited with an error'}`);
	}
	const notes = [`Clopen now starts when you sign in to this Mac (${file}).`];
	if (blocked) {
		notes.push(`It runs now, but won't after a restart: ${turnOn}`);
		return { notes, settings: MAC_LOGIN_ITEMS };
	}
	notes.push(`macOS lists it as ${MAC_BACKGROUND_ITEM} in Login Items & Extensions → Allow in the Background. Keep that on, or Clopen won't start after a restart.`);
	return { notes };
}

async function installWindows(options: InstallOptions): Promise<InstallResult> {
	if (options.user) throw new ServiceError('--user is for Linux system services. On Windows it runs as you.');
	const powershell = windowsPowerShell();
	if (!powershell) throw new ServiceError('Windows PowerShell was not found, and it is what starts Clopen when you sign in.');
	const account = currentAccount();
	const script = windowsScriptPath();
	const shortcut = windowsShortcutPath();

	// A reinstall carries new settings: the running one goes first.
	stopWindowsService();
	mkdirSync(dirname(script), { recursive: true });
	mkdirSync(dirname(shortcut), { recursive: true });
	writeFileSync(script, windowsServiceScript(account, options.env));
	const createShortcut = [
		`$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${powerShellQuote(shortcut)})`,
		`$s.TargetPath = ${powerShellQuote(powershell)}`,
		`$s.Arguments = ${powerShellQuote(windowsScriptArguments(script))}`,
		`$s.WorkingDirectory = ${powerShellQuote(account.home)}`,
		// Minimized: the moment before PowerShell hides itself.
		'$s.WindowStyle = 7',
		"$s.Description = 'Clopen'",
		'$s.Save()'
	].join('; ');
	mustRun([powershell, '-NoProfile', '-NonInteractive', '-Command', createShortcut], 'Adding Clopen to startup');
	mustRun([powershell, ...WINDOWS_SCRIPT_FLAGS, script], 'Starting Clopen');

	const notes = [`Clopen now starts when you sign in to Windows (${shortcut}).`];
	if (windowsStartupDisabled()) {
		notes.push('It runs now, but won\'t after a restart: “Clopen” is turned off in Settings → Apps → Startup. Turn it on there.');
		return { notes, settings: WINDOWS_STARTUP_APPS };
	}
	notes.push('It is listed as “Clopen” in Settings → Apps → Startup. Keep that on, or Clopen won\'t start after a restart.');
	return { notes };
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
	if (state.manager === 'startup') {
		stopWindowsService();
		rmSync(state.file, { force: true });
		rmSync(windowsScriptPath(), { force: true });
		// Windows keeps the on/off switch for a removed entry; a later install starts fresh.
		run(['reg', 'delete', WINDOWS_APPROVED_KEY, '/v', WINDOWS_SHORTCUT, '/f']);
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

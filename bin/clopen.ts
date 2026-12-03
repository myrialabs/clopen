#!/usr/bin/env bun

// Runtime guard — Bun only, reject Node.js and Deno
if (typeof globalThis.Bun === 'undefined') {
	console.error('Error: Clopen requires Bun runtime.');
	console.error('Node.js and Deno are not supported.');
	console.error('');
	console.error('Install Bun: https://bun.sh');
	console.error('Then run:    bun clopen');
	process.exit(1);
}

/**
 * Clopen CLI
 *
 * `clopen` starts Clopen (or says where it already runs); the other commands
 * look at it, open it, update it, or get back into it. Everything a command
 * needs to know about a running Clopen comes from its `server.json`
 * (shared/utils/runtime-info.ts).
 *
 * This file is the launcher: it supervises the server for as long as Clopen
 * runs, so it may import only builtins and project files
 * (shared/utils/launcher-fingerprint.ts). Commands that need the backend load
 * it with a dynamic import, in their own short-lived process.
 *
 * Exit codes: 0 done · 1 failed · 2 wrong usage · 3 not running (status, open)
 * · 78 cannot start as configured (shared/utils/supervisor-protocol.ts).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { stopOnSignals, stopRequestedBySignal, supervise } from '../shared/utils/process-supervisor';
import { LAUNCHER_FINGERPRINT_ENV, computeLauncherFingerprint } from '../shared/utils/launcher-fingerprint';
import { findRunningServer, readRuntimeInfo, type RuntimeInfo } from '../shared/utils/runtime-info';

const __dirname = join(import.meta.dir, '..');
const DIST_DIR = join(__dirname, 'dist');

const DEFAULT_PORT = 9141;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const EXIT_USAGE = 2;
const EXIT_NOT_RUNNING = 3;

// ============================================================
// Output — colors and the spinner only on a terminal; in a log (Docker,
// systemd, a platform's log view) every line stays plain.
// ============================================================

const TTY = process.stdout.isTTY === true;
const paint = (code: string) => (text: string) => (TTY ? `\x1b[${code}m${text}\x1b[0m` : text);
const cyan = paint('36');
const green = paint('32');
const yellow = paint('33');
const red = paint('31');
const dim = paint('2');

let spinnerInterval: Timer | null = null;
let spinnerMessage = '';

function startSpinner(message: string) {
	if (!TTY) return;
	spinnerMessage = message;
	if (!spinnerInterval) {
		const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
		let i = 0;
		spinnerInterval = setInterval(() => {
			process.stdout.write(`\r\x1b[K${frames[i]} ${spinnerMessage}`);
			i = (i + 1) % frames.length;
		}, 80);
	}
}

function stopSpinner() {
	if (spinnerInterval) {
		clearInterval(spinnerInterval);
		spinnerInterval = null;
		process.stdout.write('\r\x1b[K');
	}
}

process.on('exit', () => {
	if (spinnerInterval) clearInterval(spinnerInterval);
});

function fail(message: string, code = 1, hint?: string): never {
	stopSpinner();
	console.error(red(`✗ ${message}`));
	if (hint) console.error(`  ${hint}`);
	process.exit(code);
}

// ============================================================
// Arguments
// ============================================================

type Command = 'start' | 'status' | 'open' | 'logs' | 'doctor' | 'update' | 'service' | 'recover' | 'reset' | 'version' | 'help';
const COMMANDS: Command[] = ['status', 'open', 'logs', 'doctor', 'update', 'service', 'recover', 'reset', 'version', 'help'];
const SERVICE_ACTIONS = ['install', 'uninstall', 'status'] as const;
type ServiceAction = (typeof SERVICE_ACTIONS)[number];

interface Options {
	command: Command;
	serviceAction?: ServiceAction;
	user?: string;
	port?: number;
	host?: string;
	dataDir?: string;
	tunnel?: boolean;
	open?: boolean;
	debug?: boolean;
	json?: boolean;
	check?: boolean;
	follow?: boolean;
	yes?: boolean;
}

function showHelp() {
	console.log(`
${cyan('Clopen')} — a web workspace for AI coding agents

${dim('USAGE')}
  clopen [command] [options]

${dim('COMMANDS')}
  (none)            Start Clopen — or show where it already runs
  status            Is it running? Address, version, data folder
  open              Open Clopen in your browser
  logs              Show the server log (-f to keep following)
  doctor            Check this setup and say what to fix
  update            Install the latest version and restart Clopen
  service install   Keep Clopen running: start it with the machine
  service uninstall Stop doing that
  service status    Is it installed, running, and will it start on its own?
  recover           Can't sign in? Get a one-time sign-in link
  reset             Delete all of Clopen's data (asks first)
  version           Show the installed version
  help              Show this help

${dim('OPTIONS')}
  -p, --port <n>    Port (default ${DEFAULT_PORT})                  ${dim('CLOPEN_PORT')}
      --host <addr> Address to listen on (default localhost;     ${dim('CLOPEN_HOST')}
                    0.0.0.0 for every address)
      --data-dir <d> Data folder (default ~/.clopen)             ${dim('CLOPEN_DATA_DIR')}
      --tunnel      Free public https address (temporary)      ${dim('CLOPEN_TUNNEL=1')}
      --open        Open the browser once Clopen is running
      --debug       Debug logging                               ${dim('CLOPEN_DEBUG=true')}
      --json        status, doctor: machine-readable output
      --check       update: only check, don't install
  -f, --follow      logs: keep following
  -y, --yes         reset: don't ask
      --user <name> service install, as root: the user it runs as
  -h, --help        Show this help
  -v, --version     Show the installed version

${dim('EXAMPLES')}
  clopen --open             Start and open the browser
  clopen --host 0.0.0.0     Reachable from other devices (sign-in required)
  clopen --tunnel           Get an https address right away (a server with no domain)
  clopen status --json      For scripts
  clopen service install --tunnel   Always running, with an https address

More: https://github.com/myrialabs/clopen
`);
}

function parseArguments(argv: string[]): Options {
	const options: Options = { command: 'start' };
	const value = (flag: string, next: string | undefined): string => {
		if (!next || next.startsWith('-')) fail(`${flag} needs a value`, EXIT_USAGE, 'See: clopen help');
		return next;
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case '-h':
			case '--help':
				options.command = 'help';
				break;
			case '-v':
			case '--version':
				options.command = 'version';
				break;
			case '-p':
			case '--port': {
				const raw = value(arg, argv[++i]);
				const port = Number(raw);
				if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
					fail(`"${raw}" is not a port — use a number from ${MIN_PORT} to ${MAX_PORT}`, EXIT_USAGE);
				}
				options.port = port;
				break;
			}
			case '--host':
				options.host = value(arg, argv[++i]);
				break;
			case '--data-dir':
				options.dataDir = value(arg, argv[++i]);
				break;
			case '--tunnel':
				options.tunnel = true;
				break;
			case '--open':
				options.open = true;
				break;
			case '--debug':
				options.debug = true;
				break;
			case '--json':
				options.json = true;
				break;
			case '--check':
				options.check = true;
				break;
			case '-f':
			case '--follow':
				options.follow = true;
				break;
			case '-y':
			case '--yes':
				options.yes = true;
				break;
			case '--user':
				options.user = value(arg, argv[++i]);
				break;
			default:
				if (!arg.startsWith('-') && COMMANDS.includes(arg as Command) && options.command === 'start') {
					options.command = arg as Command;
					break;
				}
				if (options.command === 'service' && !options.serviceAction && SERVICE_ACTIONS.includes(arg as ServiceAction)) {
					options.serviceAction = arg as ServiceAction;
					break;
				}
				fail(`Unknown ${arg.startsWith('-') ? 'option' : 'command'} "${arg}"`, EXIT_USAGE, 'See: clopen help');
		}
	}
	if (options.command === 'service' && !options.serviceAction) {
		fail('Which one: clopen service install, uninstall or status?', EXIT_USAGE);
	}
	return options;
}

// ============================================================
// Helpers
// ============================================================

function getVersion(): string {
	try {
		return (JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf-8')) as { version?: string }).version || '0.0.0';
	} catch {
		return '0.0.0';
	}
}

function isNewerVersion(current: string, latest: string): boolean {
	const a = current.split('.').map(Number);
	const b = latest.split('.').map(Number);
	for (let i = 0; i < 3; i++) {
		if ((b[i] || 0) > (a[i] || 0)) return true;
		if ((b[i] || 0) < (a[i] || 0)) return false;
	}
	return false;
}

/** The data folder, as the server resolves it (backend/utils/env.ts). */
function dataDir(): string {
	return process.env.CLOPEN_DATA_DIR?.trim() || join(homedir(), '.clopen');
}

function serverLogPath(): string {
	return join(dataDir(), 'logs', 'server.log');
}

/** Open a URL in the browser; false when this machine has no way to (a server without a desktop). */
function openInBrowser(url: string): boolean {
	const command = process.platform === 'darwin' ? ['open', url]
		: process.platform === 'win32' ? ['cmd', '/c', 'start', '', url]
			: ['xdg-open', url];
	try {
		const proc = Bun.spawnSync(command, { stdout: 'ignore', stderr: 'ignore' });
		return proc.exitCode === 0;
	} catch {
		return false;
	}
}

function describeRunning(info: RuntimeInfo): string[] {
	const lines = [`  ${dim('Open:')}    ${info.localUrl}`];
	if (info.publicUrl) lines.push(`  ${dim('Public:')}  ${info.publicUrl}`);
	lines.push(`  ${dim('Data:')}    ${dataDir()}`);
	return lines;
}

async function fetchLatest(): Promise<string> {
	const response = await fetch('https://registry.npmjs.org/@myrialabs/clopen/latest', { signal: AbortSignal.timeout(15_000) });
	if (!response.ok) throw new Error(`the npm registry answered ${response.status}`);
	return ((await response.json()) as { version: string }).version;
}

/** Run a backend-backed command quietly: no debug output in a CLI answer. */
function quietBackend(): void {
	process.env.NODE_ENV = 'production';
	delete process.env.CLOPEN_DEBUG;
}

// ============================================================
// Commands
// ============================================================

async function cmdStatus(options: Options) {
	const info = await findRunningServer(dataDir());
	if (options.json) {
		console.log(JSON.stringify(info ? { running: true, ...info, dataDir: dataDir() } : { running: false, dataDir: dataDir() }, null, 2));
		process.exit(info ? 0 : EXIT_NOT_RUNNING);
	}
	if (!info) {
		console.log(`Clopen is ${yellow('not running')}.`);
		console.log(`  Start it with: ${cyan('clopen')}`);
		process.exit(EXIT_NOT_RUNNING);
	}
	const minutes = Math.round((Date.now() - new Date(info.startedAt).getTime()) / 60000);
	console.log(`Clopen v${info.version} is ${green('running')} ${dim(`(pid ${info.pid}, up ${minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`})`)}`);
	for (const line of describeRunning(info)) console.log(line);
}

async function cmdOpen() {
	const info = await findRunningServer(dataDir());
	if (!info) fail('Clopen is not running.', EXIT_NOT_RUNNING, `Start it and open it with: clopen --open`);
	if (!openInBrowser(info.localUrl)) console.log(`Open ${info.localUrl} in your browser.`);
}

async function cmdLogs(options: Options) {
	const path = serverLogPath();
	if (!existsSync(path)) fail(`No log yet at ${path}`, 1, 'It is written while Clopen runs from `clopen`.');
	const text = readFileSync(path, 'utf-8');
	process.stdout.write(text.split('\n').slice(-200).join('\n'));
	if (!options.follow) return;
	let offset = statSync(path).size;
	setInterval(() => {
		try {
			const size = statSync(path).size;
			if (size < offset) offset = 0; // rotated
			if (size > offset) {
				const fd = Bun.file(path).slice(offset, size);
				void fd.text().then((chunk) => process.stdout.write(chunk));
				offset = size;
			}
		} catch {
			// Rotating; the next tick picks it up.
		}
	}, 500);
	await new Promise(() => {});
}

async function cmdUpdate(options: Options) {
	const current = getVersion();
	startSpinner('Checking for updates...');
	let latest: string;
	try {
		latest = await fetchLatest();
	} catch (error) {
		fail(`Couldn't check for updates: ${error instanceof Error ? error.message : error}`);
	}
	stopSpinner();

	if (!isNewerVersion(current, latest)) {
		console.log(`${green('✓')} Clopen v${current} is the latest.`);
		return;
	}
	console.log(`New version: v${current} → ${green(`v${latest}`)}`);
	if (options.check) {
		console.log(`  Install it with: ${cyan('clopen update')}`);
		return;
	}

	quietBackend();
	const { updateEnv, updateInstallBlocker } = await import('../backend/update/install-method');
	const blocker = updateInstallBlocker();
	if (blocker) fail(blocker);

	startSpinner(`Installing v${latest}...`);
	const proc = Bun.spawn(['bun', 'add', '-g', '@myrialabs/clopen@latest'], { stdout: 'pipe', stderr: 'pipe', env: updateEnv() });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exitCode = await proc.exited;
	stopSpinner();
	if (exitCode !== 0) {
		console.error(red('✗ The update failed:'));
		console.error((stdout + '\n' + stderr).trim());
		process.exit(exitCode);
	}
	console.log(`${green('✓')} Installed v${latest}.`);

	// A running Clopen moves onto it by itself when it can: same launcher (the
	// one running cannot replace itself) and a supervisor to start it again.
	const running = await findRunningServer(dataDir());
	if (!running) {
		console.log(`  Start it with: ${cyan('clopen')}`);
		return;
	}
	let installedLauncher: string | null = null;
	try {
		installedLauncher = computeLauncherFingerprint(__dirname);
	} catch {
		// Unknown — treated as changed.
	}
	const canRestart = process.platform !== 'win32' && running.supervisorPid !== null
		&& running.launcherFingerprint !== null && running.launcherFingerprint === installedLauncher;
	if (!canRestart) {
		console.log(`  Restart Clopen to finish: stop it (Ctrl+C where it runs, or restart its service) and start it again.`);
		return;
	}
	startSpinner('Restarting Clopen...');
	try {
		process.kill(running.pid, 'SIGUSR2');
	} catch {
		fail('Couldn\'t ask Clopen to restart.', 1, 'Stop it and start it again to finish the update.');
	}
	const deadline = Date.now() + 90_000;
	while (Date.now() < deadline) {
		await Bun.sleep(1000);
		const now = readRuntimeInfo(dataDir());
		if (now && now.pid !== running.pid && now.version === latest && (await findRunningServer(dataDir()))) {
			stopSpinner();
			console.log(`${green('✓')} Clopen v${latest} is running at ${now.localUrl}`);
			return;
		}
	}
	fail('Clopen is taking long to come back.', 1, 'Check with: clopen status (a database upgrade can take a while).');
}

/** `code` in a check's text: a command or a place in the UI. */
function withCommands(text: string): string {
	return text.replace(/`([^`]+)`/g, (_, code: string) => cyan(code));
}

async function cmdDoctor(options: Options) {
	quietBackend();
	const running = await findRunningServer(dataDir());
	const { runDoctor } = await import('../backend/deploy/doctor');
	const publicUrls = new Set<string>();
	if (running?.publicUrl) publicUrls.add(running.publicUrl.replace(/\/+$/, ''));
	// The configured public address lives in the database: read it, never migrate it.
	if (existsSync(join(dataDir(), 'app.db'))) {
		try {
			const { connectExistingDatabase } = await import('../backend/database/index');
			const { readSystemSetting } = await import('../backend/settings/system-settings');
			await connectExistingDatabase();
			const configured = readSystemSetting((s) => (typeof s.publicBaseUrl === 'string' && s.publicBaseUrl.trim() ? s.publicBaseUrl.trim() : undefined), null);
			if (configured) publicUrls.add(configured.replace(/\/+$/, ''));
		} catch {
			// An unreadable database is the server's to report.
		}
	}

	if (!options.json) startSpinner('Checking...');
	const checks = await runDoctor({
		dataDir: dataDir(),
		port: running?.port ?? (options.port ?? (process.env.CLOPEN_PORT ? parseInt(process.env.CLOPEN_PORT) : DEFAULT_PORT)),
		host: running?.host ?? options.host ?? process.env.CLOPEN_HOST ?? 'localhost',
		running: running !== null,
		inServer: false,
		publicUrls: [...publicUrls],
		tunnelRequested: running?.tunnelRequested ?? false,
		version: running?.version ?? getVersion()
	});
	stopSpinner();
	const failed = checks.some((check) => check.status === 'fail');

	if (options.json) {
		console.log(JSON.stringify({ ok: !failed, checks }, null, 2));
		process.exit(failed ? 1 : 0);
	}
	const marks = { ok: green('✓'), warn: yellow('!'), fail: red('✗'), info: dim('·') };
	console.log(`${cyan('Clopen')} v${getVersion()} — Doctor\n`);
	for (const check of checks) {
		console.log(`${marks[check.status]} ${check.title}${check.detail ? dim(` — ${withCommands(check.detail)}`) : ''}`);
		if (check.fix && check.status !== 'ok') console.log(`  ${withCommands(check.fix)}`);
	}
	const problems = checks.filter((check) => check.status === 'fail' || check.status === 'warn').length;
	console.log(problems === 0 ? `\n${green('✓')} Nothing to fix.` : `\n${problems} to look at. Guide: https://github.com/myrialabs/clopen/blob/main/docs/deploy.md`);
	process.exit(failed ? 1 : 0);
}

async function cmdService(options: Options) {
	quietBackend();
	const { installService, uninstallService, serviceState, serviceProblem, serviceManagerName, openServiceSettings, serviceLogCommand, ServiceError, SERVICE_ENV_KEYS } = await import('../backend/deploy/service');
	try {
		if (options.serviceAction === 'status') {
			const state = serviceState();
			if (!state.manager) {
				console.log('This system has no service manager Clopen can use.');
				return;
			}
			if (!state.installed) {
				console.log(`No Clopen service is installed. Add one: ${cyan('clopen service install')}`);
				return;
			}
			console.log(`Service: ${state.running ? green('running') : yellow('not running')} ${dim(`(${serviceManagerName(state.manager)}, ${state.file})`)}`);
			const problem = await serviceProblem(state);
			if (problem) {
				console.log(`${yellow('!')} ${problem.detail}`);
				console.log(`  ${withCommands(problem.fix)}`);
				if (problem.settings && TTY && openServiceSettings(problem.settings)) console.log(dim('  Opened the settings for you.'));
				return;
			}
			const log = serviceLogCommand(state);
			if (!state.running) console.log(`  Why: ${cyan(log ?? 'clopen logs')}`);
			return;
		}
		if (options.serviceAction === 'uninstall') {
			for (const line of uninstallService()) console.log(line);
			return;
		}

		// install
		const running = await findRunningServer(dataDir());
		if (running && !serviceState().running) {
			fail(`Clopen is already running (${running.localUrl}).`, 1, 'Stop it first — the service starts its own.');
		}
		const env: Record<string, string> = {};
		for (const key of SERVICE_ENV_KEYS) {
			const value = process.env[key]?.trim();
			if (value) env[key] = value;
		}
		if (options.port) env.CLOPEN_PORT = String(options.port);
		if (options.host) env.CLOPEN_HOST = options.host;
		if (options.tunnel) env.CLOPEN_TUNNEL = '1';
		if (options.debug) env.CLOPEN_DEBUG = 'true';
		startSpinner('Installing the service...');
		const { notes, settings } = await installService({ user: options.user, env });
		stopSpinner();
		const [done, ...more] = notes;
		console.log(`${green('✓')} ${done}`);
		for (const line of more) console.log(`  ${settings ? yellow(line) : line}`);
		if (settings && TTY && openServiceSettings(settings)) console.log(dim('  Opened the settings for you.'));
		console.log(`  Logs: ${cyan('clopen logs')}   Remove: ${cyan('clopen service uninstall')}`);
	} catch (error) {
		if (error instanceof ServiceError) fail(error.message);
		throw error;
	}
}

async function cmdRecover() {
	console.log(`${cyan('Clopen')} v${getVersion()} — Recover access\n`);
	quietBackend();
	const { initializeDatabase } = await import('../backend/database/index');
	const { createRecoveryCode, needsSetup } = await import('../backend/auth/auth-service');
	const { recoveryLines, noLoginLines } = await import('../backend/auth/recovery');
	const { getAuthMode } = await import('../backend/settings/system-settings');

	await initializeDatabase();
	const running = readRuntimeInfo(dataDir());
	const port = running?.port ?? (process.env.CLOPEN_PORT ? parseInt(process.env.CLOPEN_PORT) : DEFAULT_PORT);

	// Nothing to recover yet. The setup code lives only in the running server,
	// which printed it — and the launcher kept that output.
	if (needsSetup()) {
		console.log(`Clopen isn't set up yet. Open http://localhost:${port} on this computer — no code needed.`);
		console.log(`  From another device, use the setup code the server printed: ${cyan('clopen logs')}`);
		return;
	}
	if (getAuthMode() === 'none') {
		for (const line of noLoginLines(port)) console.log(line);
		return;
	}
	try {
		const { deviceCode, expiresAt } = createRecoveryCode();
		for (const line of recoveryLines(deviceCode, expiresAt, port)) console.log(line);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), 1, `Data folder: ${dataDir()}`);
	}
}

async function cmdReset(options: Options) {
	const running = await findRunningServer(dataDir());
	if (running) {
		fail(`Clopen is running (${running.localUrl}).`, 1, 'Stop it first — or use Settings → Storage → Clear all data while it runs.');
	}
	console.log(`${cyan('Clopen')} — Reset\n`);
	console.log(red(`This deletes everything in ${dataDir()}: projects, chats, settings and sign-in.`));
	console.log('It cannot be undone.\n');

	if (!options.yes) {
		if (!process.stdin.isTTY) fail('Nothing deleted.', EXIT_USAGE, 'To confirm without a terminal, run: clopen reset --yes');
		process.stdout.write('Type "yes" to delete everything: ');
		const answer = await new Promise<string>((resolve) => {
			process.stdin.once('data', (data: Buffer) => resolve(data.toString().trim()));
		});
		process.stdin.pause();
		if (answer !== 'yes') {
			console.log('\nNothing deleted.');
			return;
		}
	}

	startSpinner('Deleting...');
	quietBackend();
	const { initializeDatabase, closeDatabase } = await import('../backend/database/index');
	const { getClopenDir } = await import('../backend/utils/paths');
	const { resetEnvironment } = await import('../backend/engine/adapters/claude/environment');
	const { emptyDirectory } = await import('../backend/utils/empty-dir');

	await initializeDatabase();
	closeDatabase();
	// Its contents, not the folder: it is often a volume's mount point.
	await emptyDirectory(getClopenDir());
	resetEnvironment();
	await initializeDatabase();
	stopSpinner();
	console.log(`${green('✓')} Everything was deleted. Start fresh with: ${cyan('clopen')}`);
}

// ============================================================
// Start
// ============================================================

/**
 * The server's output, also kept in `<dataDir>/logs/server.log` for
 * `clopen logs` — the one place to look when Clopen runs as a service with
 * nobody watching its terminal. Rotated at 5 MB, one old file kept.
 */
function serverLogWriter(): (chunk: Uint8Array) => void {
	const path = serverLogPath();
	const MAX_BYTES = 5 * 1024 * 1024;
	let size = 0;
	try {
		mkdirSync(join(dataDir(), 'logs'), { recursive: true });
		size = existsSync(path) ? statSync(path).size : 0;
	} catch {
		return () => {};
	}
	return (chunk) => {
		try {
			if (size + chunk.byteLength > MAX_BYTES) {
				renameSync(path, `${path}.1`);
				size = 0;
			}
			appendFileSync(path, chunk);
			size += chunk.byteLength;
		} catch {
			// A log that cannot be written must not stop Clopen.
		}
	};
}

async function startServer(options: Options) {
	const running = await findRunningServer(dataDir());
	if (running) {
		console.log(`Clopen is already ${green('running')}.`);
		for (const line of describeRunning(running)) console.log(line);
		if (options.open) openInBrowser(running.localUrl);
		return;
	}
	if (!existsSync(DIST_DIR)) {
		fail('Clopen is missing its web files (dist/).', 1, 'Reinstall it: bun add -g @myrialabs/clopen');
	}

	console.log(`\n${cyan('Clopen')} v${getVersion()}\n`);

	// cwd is set to __dirname (package root) below so Bun picks up bunfig.toml,
	// which preloads the node:v8 isBuildingSnapshot shim before the backend's
	// import graph — see bunfig.toml and backend/utils/bun-compat.ts.
	const startScript = join(__dirname, 'scripts/start.ts');

	// Configuration is the shell environment plus the CLI flags, flags winning.
	const env = { ...process.env };
	if (options.port) env.CLOPEN_PORT = options.port.toString();
	if (options.host) env.CLOPEN_HOST = options.host;
	if (options.debug) env.CLOPEN_DEBUG = 'true';
	if (options.tunnel) env.CLOPEN_TUNNEL = '1';
	// What this launcher is running, so the server can tell whether an update
	// changed it (then only a manual restart of `clopen` applies the update).
	try {
		env[LAUNCHER_FINGERPRINT_ENV] = computeLauncherFingerprint(__dirname);
	} catch {
		// Without it the server just offers the manual restart.
	}

	startSpinner('Starting server...');

	// Output is forwarded as-is, and kept for `clopen logs`; the first chunk
	// means the server is up.
	const writeLog = serverLogWriter();
	let spinnerActive = TTY;
	const forward = (target: NodeJS.WriteStream) => (chunk: Uint8Array) => {
		if (spinnerActive) {
			stopSpinner();
			spinnerActive = false;
		}
		writeLog(chunk);
		try {
			target.write(chunk);
		} catch {
			// The terminal is gone; the server keeps running regardless.
		}
	};

	if (options.open) {
		void (async () => {
			for (let i = 0; i < 120; i++) {
				await Bun.sleep(500);
				const info = await findRunningServer(dataDir());
				if (info) {
					openInBrowser(info.localUrl);
					return;
				}
			}
		})();
	}

	// Supervised: its own process group, restarted if it stops without being
	// asked to, stopped with Ctrl+C / SIGTERM (e.g. `docker stop`) as before.
	// See shared/utils/process-supervisor.ts.
	const server = supervise({
		name: 'server',
		cmd: ['bun', startScript],
		cwd: __dirname,
		env,
		onStdout: forward(process.stdout),
		onStderr: forward(process.stderr),
		log: (line) => {
			if (spinnerActive) {
				stopSpinner();
				spinnerActive = false;
			}
			writeLog(new TextEncoder().encode(`${line}\n`));
			console.error(line);
		},
		reportFile: join(dataDir(), 'logs', 'supervisor.log')
	});
	stopOnSignals([server]);

	const code = await server.done;
	if (spinnerActive) stopSpinner();
	// A stop asked for by Ctrl+C (or a closed terminal) exits from its handler.
	if (!stopRequestedBySignal()) process.exit(code);
}

// ============================================================
// Main
// ============================================================

async function main() {
	try {
		// Git helper subcommands are intercepted BEFORE argument parsing and before
		// anything starts a server: git spawns these mid-command, expects an answer
		// on stdout, and expects the process to exit. They are not user-facing, so
		// they are deliberately absent from `--help` and from the option parser,
		// which would reject them as unknown.
		// Imported here rather than at the top: the git helper runs in a process
		// of its own each time git calls it, so it is not part of the long-running
		// launcher — and must stay out of its fingerprint (launcher-fingerprint.ts).
		const { runGitHelper } = await import('../backend/git/identity/cli');
		const helperExit = await runGitHelper(process.argv.slice(2));
		if (helperExit !== null) process.exit(helperExit);

		const options = parseArguments(process.argv.slice(2));
		// --data-dir is the same as CLOPEN_DATA_DIR, for the server and every command.
		if (options.dataDir) process.env.CLOPEN_DATA_DIR = options.dataDir;

		switch (options.command) {
			case 'help':
				showHelp();
				return;
			case 'version':
				console.log(`v${getVersion()}`);
				return;
			case 'status':
				return await cmdStatus(options);
			case 'open':
				return await cmdOpen();
			case 'logs':
				return await cmdLogs(options);
			case 'doctor':
				return await cmdDoctor(options);
			case 'service':
				await cmdService(options);
				process.exit(0);
			// eslint-disable-next-line no-fallthrough
			case 'update':
				await cmdUpdate(options);
				process.exit(0);
			// eslint-disable-next-line no-fallthrough
			case 'recover':
				await cmdRecover();
				process.exit(0);
			// eslint-disable-next-line no-fallthrough
			case 'reset':
				await cmdReset(options);
				process.exit(0);
			// eslint-disable-next-line no-fallthrough
			default:
				await startServer(options);
		}
	} catch (error) {
		fail(`Clopen couldn't start: ${error instanceof Error ? error.message : error}`);
	}
}

main();

/**
 * What the `clopen` commands (bin/cli.ts) and the core that runs Clopen
 * (bin/serve.ts) share: output, arguments, and where things are.
 *
 * Neither the launcher (bin/clopen.ts) nor its fingerprint loads this up front,
 * so it can change freely.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { RuntimeInfo } from '../shared/utils/runtime-info';

/** The package root: where bin/, scripts/ and dist/ are. */
export const PACKAGE_ROOT = join(import.meta.dir, '..');
export const DIST_DIR = join(PACKAGE_ROOT, 'dist');

export const DEFAULT_PORT = 9141;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
export const EXIT_USAGE = 2;
export const EXIT_NOT_RUNNING = 3;

// ============================================================
// Output — colors and the spinner only on a terminal; in a log (Docker,
// systemd, a platform's log view) every line stays plain.
// ============================================================

export const TTY = process.stdout.isTTY === true;
const paint = (code: string) => (text: string) => (TTY ? `\x1b[${code}m${text}\x1b[0m` : text);
export const cyan = paint('36');
export const green = paint('32');
export const yellow = paint('33');
export const red = paint('31');
export const dim = paint('2');

let spinnerInterval: Timer | null = null;
let spinnerMessage = '';

export function startSpinner(message: string) {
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

export function stopSpinner() {
	if (spinnerInterval) {
		clearInterval(spinnerInterval);
		spinnerInterval = null;
		process.stdout.write('\r\x1b[K');
	}
}

process.on('exit', () => {
	if (spinnerInterval) clearInterval(spinnerInterval);
});

export function fail(message: string, code = 1, hint?: string): never {
	stopSpinner();
	console.error(red(`✗ ${message}`));
	if (hint) console.error(`  ${hint}`);
	process.exit(code);
}

// ============================================================
// Arguments
// ============================================================

export type Command = 'start' | 'status' | 'open' | 'logs' | 'doctor' | 'update' | 'service' | 'recover' | 'reset' | 'version' | 'help';
const COMMANDS: Command[] = ['status', 'open', 'logs', 'doctor', 'update', 'service', 'recover', 'reset', 'version', 'help'];
const SERVICE_ACTIONS = ['install', 'uninstall', 'status'] as const;
export type ServiceAction = (typeof SERVICE_ACTIONS)[number];

export interface Options {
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

export function parseArguments(argv: string[]): Options {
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

export function getVersion(): string {
	try {
		return (JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf-8')) as { version?: string }).version || '0.0.0';
	} catch {
		return '0.0.0';
	}
}

/** The data folder, as the server resolves it (backend/utils/env.ts). */
export function dataDir(): string {
	return process.env.CLOPEN_DATA_DIR?.trim() || join(homedir(), '.clopen');
}

export function serverLogPath(): string {
	return join(dataDir(), 'logs', 'server.log');
}

/** Open a URL in the browser; false when this machine has no way to (a server without a desktop). */
export function openInBrowser(url: string): boolean {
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

export function describeRunning(info: RuntimeInfo): string[] {
	const lines = [`  ${dim('Open:')}    ${info.localUrl}`];
	if (info.publicUrl) lines.push(`  ${dim('Public:')}  ${info.publicUrl}`);
	lines.push(`  ${dim('Data:')}    ${dataDir()}`);
	return lines;
}

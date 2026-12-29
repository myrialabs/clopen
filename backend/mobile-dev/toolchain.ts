import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { LocalCommandRunner } from '../host/runner';
import { tryRun } from '../containers/runtime';
import { resolveBinary } from '../utils/cli';
import { refreshProcessPath } from '../utils/path-enrich';
import { getMobileInstallRoot } from './config';

const runner = new LocalCommandRunner();
const PROBE_TIMEOUT_MS = 10_000;

export interface JavaToolchain {
	path: string;
	home: string;
	version: string;
	fromSystem: boolean;
}

function realPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

export function isSystemJavaPath(path: string | null): boolean {
	if (!path || process.platform === 'win32') return false;
	const resolved = realPath(path).replace(/\\/g, '/');
	if (/^\/(?:opt\/homebrew|usr\/local\/(?:Cellar|opt)|home\/linuxbrew\/\.linuxbrew)\//i.test(resolved)) return false;
	return (
		['/usr/bin', '/bin', '/usr/local/bin', '/usr/sbin', '/sbin'].includes(dirname(resolved)) ||
		resolved.startsWith('/System/Library/Frameworks/JavaVM.framework/') ||
		resolved.startsWith('/usr/lib/jvm/')
	);
}

export function javaHomeFromPath(path: string, systemHome: string | null = null): string | null {
	const resolved = realPath(path);
	// macOS ships these launchers even when no JDK is installed.
	if (process.platform === 'darwin' && isSystemJavaPath(path)) return systemHome;
	const home = dirname(dirname(resolved));
	return existsSync(join(home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac')) ? home : null;
}

async function systemJavaHome(): Promise<string | null> {
	if (process.platform !== 'darwin') return null;
	for (const args of [['-v', '17'], []]) {
		const result = await tryRun(runner, ['/usr/libexec/java_home', ...args], PROBE_TIMEOUT_MS);
		const home = result?.code === 0 ? result.stdout.trim() : '';
		if (home && existsSync(join(home, 'bin', 'java')) && existsSync(join(home, 'bin', 'javac'))) return home;
	}
	return null;
}

async function windowsJavaCandidates(): Promise<string[]> {
	if (process.platform !== 'win32') return [];
	const script = `
$homes = @('User', 'Machine', 'Process' | ForEach-Object { [Environment]::GetEnvironmentVariable('JAVA_HOME', $_) } | Where-Object { $_ })
if ($homes.Count -gt 0) { $env:JAVA_HOME = $homes[0] }
$paths = @($homes | ForEach-Object { Join-Path ([Environment]::ExpandEnvironmentVariables($_.Trim().Trim('"'))) 'bin\\java.exe' })
$combined = @('User', 'Machine', 'Process' | ForEach-Object { [Environment]::GetEnvironmentVariable('Path', $_) }) -join ';'
$paths += @($combined -split ';' | Where-Object { $_.Trim() } | ForEach-Object { Join-Path ([Environment]::ExpandEnvironmentVariables($_.Trim().Trim('"'))) 'java.exe' })
[PSCustomObject]@{ paths = @($paths | Select-Object -Unique) } | ConvertTo-Json -Compress
`;
	const encoded = Buffer.from(script, 'utf16le').toString('base64');
	const result = await tryRun(
		runner,
		['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
		PROBE_TIMEOUT_MS
	);
	if (result.code !== 0) return [];
	try {
		const payload = JSON.parse(result.stdout.trim()) as { paths?: unknown };
		return Array.isArray(payload.paths) ? payload.paths.filter((path): path is string => typeof path === 'string') : [];
	} catch {
		return [];
	}
}

export async function resolveJavaToolchain(preferredPaths: string[] = []): Promise<JavaToolchain | null> {
	await refreshProcessPath();
	const systemHome = await systemJavaHome();
	const windowsPaths = await windowsJavaCandidates();
	const executable = process.platform === 'win32' ? 'java.exe' : 'java';
	const home = homedir();
	const studio =
		process.platform === 'darwin'
			? [
					'/Applications/Android Studio.app/Contents/jbr/Contents/Home',
					join(home, 'Applications', 'Android Studio.app', 'Contents', 'jbr', 'Contents', 'Home')
				]
			: process.platform === 'win32'
				? [join(process.env.ProgramFiles || 'C:\\Program Files', 'Android', 'Android Studio', 'jbr')]
				: ['/opt/android-studio/jbr', join(home, 'android-studio', 'jbr'), join(home, 'jdk', '17')];
	const candidates = [
		...(systemHome ? ['/usr/bin/java'] : []),
		...preferredPaths,
		...windowsPaths,
		...(process.env.JAVA_HOME ? [join(process.env.JAVA_HOME, 'bin', executable)] : []),
		resolveBinary('java'),
		...studio.map((path) => join(path, 'bin', executable)),
		...(process.platform === 'darwin'
			? [
					'/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home/bin/java',
					'/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home/bin/java'
				]
			: []),
		join(getMobileInstallRoot(), 'jdk', '17', process.platform === 'darwin' ? 'Contents/Home' : '', 'bin', executable)
	];
	const seen = new Set<string>();
	for (const path of candidates) {
		if (!path || !existsSync(path)) continue;
		const key = realPath(path);
		if (seen.has(key)) continue;
		seen.add(key);
		const javaHome = javaHomeFromPath(path, systemHome);
		if (!javaHome) continue;
		const result = await tryRun(runner, [path, '-version'], PROBE_TIMEOUT_MS);
		if (!result || result.code !== 0) continue;
		const output = `${result.stdout}\n${result.stderr}`;
		const version =
			output.match(/(?:openjdk|java) version\s+"?([^\s"]+)/i)?.[1] ?? output.match(/\bopenjdk\s+([^\s]+)/i)?.[1];
		if (version) return { path, home: javaHome, version, fromSystem: isSystemJavaPath(path) };
	}
	return null;
}

export function resolveAndroidSdkPath(installRoot = getMobileInstallRoot()): string {
	const explicit = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
	if (explicit) return explicit;
	for (const [name, directory] of [
		['adb', 'platform-tools'],
		['emulator', 'emulator']
	] as const) {
		const binary = resolveBinary(name);
		if (!binary) continue;
		const path = realPath(binary);
		if (basename(dirname(path)).toLowerCase() === directory) return dirname(dirname(path));
	}
	const hostSdk =
		process.platform === 'darwin'
			? join(homedir(), 'Library', 'Android', 'sdk')
			: process.platform === 'win32'
				? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Android', 'Sdk')
				: join(homedir(), 'Android', 'Sdk');
	if (
		['platform-tools', 'cmdline-tools', 'emulator', 'platforms', 'build-tools'].some((directory) =>
			existsSync(join(hostSdk, directory))
		)
	)
		return hostSdk;
	return join(installRoot, 'android-sdk');
}

export function resolveAndroidTool(
	name: 'android' | 'sdkmanager' | 'avdmanager' | 'adb' | 'emulator',
	sdk = resolveAndroidSdkPath()
): string | null {
	const executable = process.platform === 'win32' ? `${name}.${name.endsWith('manager') ? 'bat' : 'exe'}` : name;
	const directory =
		name === 'adb' ? 'platform-tools' : name === 'emulator' ? 'emulator' : join('cmdline-tools', 'latest', 'bin');
	const candidates = [
		join(sdk, directory, executable),
		resolveBinary(name),
		...(process.platform === 'darwin'
			? ['/opt/homebrew/bin', '/usr/local/bin'].map((path) => join(path, executable))
			: []),
		...(name === 'android' ? [join(getMobileInstallRoot(), 'bin', executable)] : [])
	];
	return candidates.find((path): path is string => Boolean(path && existsSync(path))) ?? null;
}

export function resolveFlutterSdkPath(binary: string | null): string | null {
	return binary ? dirname(dirname(realPath(binary))) : null;
}

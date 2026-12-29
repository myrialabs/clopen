import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import type { MobileDevEnvironmentStatus, MobileDevEnvironmentTarget } from '$shared/types/mobile-dev';
import { resolveAndroidSdkPath, resolveAndroidTool, resolveFlutterSdkPath, resolveJavaToolchain } from './toolchain';
import { resolveBinary } from '../utils/cli';
import { refreshProcessPath } from '../utils/path-enrich';
import { resolveFvmBinary } from './fvm';

export interface EnvironmentTargets {
	pathEntries: string[];
	javaHome: string | null;
	javaPath?: string | null;
	javaFromSystem?: boolean;
	androidHome: string | null;
}

interface ResolvedJava {
	javaHome: string | null;
	javaPath: string | null;
	javaFromSystem: boolean;
}

function uniquePaths(paths: string[]): string[] {
	const seen = new Set<string>();
	return paths.filter((path) => {
		if (!path) return false;
		const resolved = resolve(path);
		const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export function selectEnvironmentPathEntries(
	target: MobileDevEnvironmentTarget,
	paths: { android: string[]; fvm: string[]; flutter: string[] }
): string[] {
	let selectedPaths = [...paths.fvm, ...paths.flutter, ...paths.android];
	if (target === 'fvm') selectedPaths = paths.fvm;
	else if (target === 'flutter') selectedPaths = paths.flutter;
	else if (target === 'android') selectedPaths = paths.android;
	return uniquePaths(selectedPaths);
}

function configuredJava(java: Awaited<ReturnType<typeof resolveJavaToolchain>>): ResolvedJava {
	return {
		javaHome: java && !java.fromSystem ? java.home : null,
		javaPath: java?.path ?? null,
		javaFromSystem: java?.fromSystem ?? false
	};
}

async function resolveConfiguredJava(profilePath: string | null): Promise<ResolvedJava> {
	const configured = profilePath ? parsePosixProfile(readProfile(profilePath)) : null;
	const candidates = [
		...(configured?.javaHome ? [join(configured.javaHome, 'bin', 'java')] : []),
		...(configured?.pathEntries ?? []).map((entry) => join(entry, 'java'))
	];
	return configuredJava(await resolveJavaToolchain(candidates));
}

async function resolveTargets(
	target: MobileDevEnvironmentTarget = 'all',
	preferredJava: ResolvedJava | null = null
): Promise<EnvironmentTargets> {
	await refreshProcessPath();
	const includeAndroid = target === 'android' || target === 'all';
	const includeFlutter = target === 'flutter' || target === 'all';
	const includeFvm = target === 'fvm' || target === 'all';
	const fvmPath = includeFvm ? resolveFvmBinary() : null;
	const javaPath = includeAndroid ? preferredJava?.javaPath ?? null : null;
	const javaFromSystem = includeAndroid && Boolean(preferredJava?.javaFromSystem);
	const javaHome = includeAndroid && !javaFromSystem ? preferredJava?.javaHome ?? null : null;
	const sdk = includeAndroid ? resolveAndroidSdkPath() : null;
	const androidHome = sdk && existsSync(sdk) ? sdk : null;
	const sdkPaths = androidHome
		? ['platform-tools', 'emulator', join('cmdline-tools', 'latest', 'bin')].map((entry) => join(androidHome, entry)).filter((path) => existsSync(path))
		: [];
	const flutterSdk = includeFlutter ? resolveFlutterSdkPath(resolveBinary('flutter')) : null;
	const flutterBin = flutterSdk ? join(flutterSdk, 'bin') : null;
	const fvmPaths = fvmPath ? [dirname(fvmPath)] : [];
	const flutterPaths = flutterBin && existsSync(flutterBin) ? [flutterBin] : [];
	const androidCli = androidHome ? resolveAndroidTool('android', androidHome) ?? resolveAndroidTool('sdkmanager', androidHome) : null;
	const androidPaths = [
		...(androidCli ? [dirname(androidCli)] : []),
		...(javaHome ? [join(javaHome, 'bin')] : []),
		...sdkPaths
	];
	const pathEntries = selectEnvironmentPathEntries(target, { android: androidPaths, fvm: fvmPaths, flutter: flutterPaths });
	return { pathEntries, javaHome, javaPath, javaFromSystem, androidHome };
}

function shellProfile(): string | null {
	const shell = basename(process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')).toLowerCase();
	const home = homedir();
	if (shell === 'zsh') return join(home, '.zshrc');
	if (shell === 'bash') {
		const bashProfile = join(home, '.bash_profile');
		return process.platform === 'darwin' && existsSync(bashProfile) ? bashProfile : join(home, '.bashrc');
	}
	if (shell === 'sh' || shell === 'dash') return join(home, '.profile');
	return null;
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildPosixEnvironmentLines(targets: EnvironmentTargets): string[] {
	const lines: string[] = [];
	if (targets.javaHome) lines.push(`export JAVA_HOME=${shellQuote(targets.javaHome)}`);
	if (targets.androidHome) lines.push(`export ANDROID_HOME=${shellQuote(targets.androidHome)}`);
	if (targets.pathEntries.length > 0) {
		lines.push(`export PATH=${targets.pathEntries.map(shellQuote).join(':')}:"$PATH"`);
	}
	return lines;
}

function readProfile(path: string): string {
	try {
		return readFileSync(path, 'utf8');
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
		throw error;
	}
}

function parseShellValue(source: string, variables: Map<string, string>, home: string): string | null {
	let value = '';
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < source.length; index++) {
		const char = source[index];
		if (char === quote) {
			quote = null;
			continue;
		}
		if (quote !== "'" && char === '\\') {
			const next = source[index + 1];
			if (!next) return null;
			if (!quote || /[$`"\\]/.test(next)) {
				value += next;
				index++;
				continue;
			}
		}
		if (!quote && (char === "'" || char === '"')) {
			quote = char;
			continue;
		}
		if (!quote && char === '#' && (index === 0 || /\s/.test(source[index - 1]))) {
			value = value.trimEnd();
			break;
		}
		if (quote !== "'" && char === '$') {
			const match = source.slice(index).match(/^\$(?:\{([A-Za-z_][A-Za-z\d_]*)\}|([A-Za-z_][A-Za-z\d_]*))/);
			if (match) {
				value += variables.get(match[1] ?? match[2]) ?? '';
				index += match[0].length - 1;
				continue;
			}
		}
		if (!quote && index === 0 && source.startsWith('~/')) value += home;
		else value += char;
	}
	return quote ? null : value;
}

export function parsePosixProfile(
	profile: string,
	environment: Record<string, string | undefined> = process.env,
	home: string = homedir()
): EnvironmentTargets {
	const variables = new Map(
		Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
	);
	const exported = new Set(variables.keys());
	variables.set('HOME', home);
	exported.add('HOME');

	for (const line of profile.split(/\r?\n/)) {
		const assignment = line.match(/^\s*(export\s+)?([A-Za-z_][A-Za-z\d_]*)=(.*?)\s*$/);
		if (assignment) {
			const [, explicitExport, name, rawValue] = assignment;
			const value = parseShellValue(rawValue, variables, home);
			if (value === null) continue;
			variables.set(name, value);
			if (explicitExport || exported.has(name)) exported.add(name);
			continue;
		}

		const exportOnly = line.match(/^\s*export\s+([A-Za-z_][A-Za-z\d_]*)\s*$/);
		if (exportOnly) exported.add(exportOnly[1]);
	}

	const exportedValue = (name: string): string | null => exported.has(name) ? variables.get(name) ?? null : null;
	return {
		pathEntries: uniquePaths((variables.get('PATH') ?? '').split(delimiter).filter(Boolean)),
		javaHome: exportedValue('JAVA_HOME'),
		androidHome: exportedValue('ANDROID_HOME') ?? exportedValue('ANDROID_SDK_ROOT')
	};
}

function sameJavaHome(configuredHome: string | null, targets: EnvironmentTargets): boolean {
	if (!configuredHome || !targets.javaHome) return false;
	if (resolve(configuredHome) === resolve(targets.javaHome)) return true;
	if (!targets.javaPath) return false;
	const executable = process.platform === 'win32' ? 'java.exe' : 'java';
	try {
		return realpathSync(join(configuredHome, 'bin', executable)) === realpathSync(targets.javaPath);
	} catch {
		return false;
	}
}

function posixStatus(targets: EnvironmentTargets, profilePath: string): MobileDevEnvironmentStatus {
	const profile = readProfile(profilePath);
	const configured = parsePosixProfile(profile);
	const activePath = new Set((process.env.PATH ?? '').split(delimiter).map((entry) => resolve(entry)).filter(Boolean));
	const configuredPath = new Set(configured.pathEntries.map((entry) => resolve(entry)));
	const missingPaths = targets.pathEntries.filter((entry) => !activePath.has(resolve(entry)) && !configuredPath.has(resolve(entry)));
	const javaConfigured = targets.javaFromSystem || !targets.javaHome || [process.env.JAVA_HOME ?? null, configured.javaHome]
		.some((entry) => sameJavaHome(entry, targets));
	const androidConfigured = !targets.androidHome || [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, configured.androidHome]
		.some((entry) => entry !== null && entry !== undefined && resolve(entry) === resolve(targets.androidHome!));
	const missingEntries = [
		...missingPaths.map((entry) => `PATH: ${entry}`),
		...(!javaConfigured ? ['JAVA_HOME'] : []),
		...(!androidConfigured ? ['ANDROID_HOME'] : [])
	];
	const canConfigure = targets.pathEntries.length > 0 || Boolean(targets.javaHome || targets.androidHome);
	return {
		supported: true,
		configured: canConfigure && missingEntries.length === 0,
		canConfigure,
		target: profilePath,
		javaPath: targets.javaPath ?? null,
		javaFromSystem: Boolean(targets.javaFromSystem),
		missingEntries
	};
}

function powerShellScript(targets: EnvironmentTargets, apply: boolean): string {
	const payload = Buffer.from(JSON.stringify(targets), 'utf8').toString('base64');
	return `
$data = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payload}')) | ConvertFrom-Json
function Normalize-Path([string]$value) {
  if ($null -eq $value) { return '' }
  $expanded = [Environment]::ExpandEnvironmentVariables($value.Trim())
  return $expanded.TrimEnd([char[]]@([char]92, [char]47)).ToLowerInvariant()
}
function Get-Status {
  $currentJava = [Environment]::GetEnvironmentVariable('JAVA_HOME', 'User')
  if (-not $currentJava) { $currentJava = [Environment]::GetEnvironmentVariable('JAVA_HOME', 'Machine') }
  if (-not $currentJava) { $currentJava = [Environment]::GetEnvironmentVariable('JAVA_HOME', 'Process') }
  if ($currentJava) { $env:JAVA_HOME = $currentJava }
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $processPath = [Environment]::GetEnvironmentVariable('Path', 'Process')
  $entries = @(($userPath + ';' + $machinePath + ';' + $processPath) -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  $missingPaths = @()
  foreach ($candidate in @($data.pathEntries)) {
    $found = $false
    foreach ($entry in $entries) {
      if ((Normalize-Path $entry) -eq (Normalize-Path $candidate)) { $found = $true; break }
    }
    if (-not $found) { $missingPaths += [string]$candidate }
  }
  $missing = @($missingPaths | ForEach-Object { "PATH: $_" })
  if ($data.javaHome -and (Normalize-Path $currentJava) -ne (Normalize-Path ([string]$data.javaHome))) { $missing += 'JAVA_HOME' }
  $currentAndroid = [Environment]::GetEnvironmentVariable('ANDROID_HOME', 'User')
  if (-not $currentAndroid) { $currentAndroid = [Environment]::GetEnvironmentVariable('ANDROID_HOME', 'Machine') }
  if (-not $currentAndroid) { $currentAndroid = [Environment]::GetEnvironmentVariable('ANDROID_HOME', 'Process') }
  if (-not $currentAndroid) { $currentAndroid = [Environment]::GetEnvironmentVariable('ANDROID_SDK_ROOT', 'User') }
  if (-not $currentAndroid) { $currentAndroid = [Environment]::GetEnvironmentVariable('ANDROID_SDK_ROOT', 'Machine') }
  if (-not $currentAndroid) { $currentAndroid = [Environment]::GetEnvironmentVariable('ANDROID_SDK_ROOT', 'Process') }
  if ($data.androidHome -and (Normalize-Path $currentAndroid) -ne (Normalize-Path ([string]$data.androidHome))) { $missing += 'ANDROID_HOME' }
  $canConfigure = (@($data.pathEntries).Count -gt 0) -or [bool]$data.javaHome -or [bool]$data.androidHome
  return [PSCustomObject]@{ configured = ($canConfigure -and $missing.Count -eq 0); canConfigure = $canConfigure; missingEntries = @($missing) }
}
if (${apply ? '$true' : '$false'}) {
  $status = Get-Status
  if ($status.canConfigure -and -not $status.configured) {
    $currentPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @($currentPath -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $machineEntries = @([Environment]::GetEnvironmentVariable('Path', 'Machine') -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $processEntries = @([Environment]::GetEnvironmentVariable('Path', 'Process') -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    foreach ($candidate in @($data.pathEntries)) {
      $found = $false
      foreach ($entry in @($entries + $machineEntries + $processEntries)) {
        if ((Normalize-Path $entry) -eq (Normalize-Path $candidate)) { $found = $true; break }
      }
      if (-not $found) { $entries += [string]$candidate }
    }
    [Environment]::SetEnvironmentVariable('Path', ($entries -join ';'), 'User')
    if ($data.javaHome -and ($status.missingEntries -contains 'JAVA_HOME')) { [Environment]::SetEnvironmentVariable('JAVA_HOME', [string]$data.javaHome, 'User') }
    if ($data.androidHome -and ($status.missingEntries -contains 'ANDROID_HOME')) { [Environment]::SetEnvironmentVariable('ANDROID_HOME', [string]$data.androidHome, 'User') }
  }
}
Get-Status | ConvertTo-Json -Compress -Depth 4
`;
}

async function runPowerShellScript(script: string, failureMessage: string): Promise<string> {
	const encoded = Buffer.from(script, 'utf16le').toString('base64');
	const child = Bun.spawn(['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe'
	});
	const [, stdout, code] = await Promise.all([
		new Response(child.stderr).text(),
		new Response(child.stdout).text(),
		child.exited
	]);
	if (code !== 0) throw new Error(failureMessage);
	return stdout;
}

async function inspectWindowsEnvironment(targets: EnvironmentTargets, apply: boolean): Promise<MobileDevEnvironmentStatus> {
	const stdout = await runPowerShellScript(powerShellScript(targets, apply), 'Could not read or update the Windows user environment.');
	const status = JSON.parse(stdout) as Pick<MobileDevEnvironmentStatus, 'configured' | 'canConfigure' | 'missingEntries'>;
	return { supported: true, target: 'Windows user environment', javaPath: targets.javaPath ?? null, javaFromSystem: Boolean(targets.javaFromSystem), ...status };
}

export async function inspectMobileDevEnvironment(target: MobileDevEnvironmentTarget = 'all'): Promise<MobileDevEnvironmentStatus> {
	const profilePath = process.platform === 'win32' ? null : shellProfile();
	const preferredJava = target === 'android' || target === 'all' ? await resolveConfiguredJava(profilePath) : null;
	const targets = await resolveTargets(target, preferredJava);
	if (process.platform === 'win32') return inspectWindowsEnvironment(targets, false);
	if (!profilePath) return { supported: false, configured: false, canConfigure: false, target: null, javaPath: targets.javaPath ?? null, javaFromSystem: Boolean(targets.javaFromSystem), missingEntries: [] };
	return posixStatus(targets, profilePath);
}

export async function addMobileDevEnvironment(target: MobileDevEnvironmentTarget = 'all'): Promise<MobileDevEnvironmentStatus> {
	const profilePath = process.platform === 'win32' ? null : shellProfile();
	const preferredJava = target === 'android' || target === 'all' ? await resolveConfiguredJava(profilePath) : null;
	const targets = await resolveTargets(target, preferredJava);
	if (process.platform === 'win32') return inspectWindowsEnvironment(targets, true);
	if (!profilePath) throw new Error('Automatic PATH setup supports zsh, bash, and sh profiles.');
	const before = posixStatus(targets, profilePath);
	if (!before.canConfigure || before.configured) return before;
	const missingPaths = before.missingEntries
		.filter((entry) => entry.startsWith('PATH: '))
		.map((entry) => entry.slice('PATH: '.length));
	const missingJava = before.missingEntries.includes('JAVA_HOME') ? targets.javaHome : null;
	const missingAndroid = before.missingEntries.includes('ANDROID_HOME') ? targets.androidHome : null;
	const lines = buildPosixEnvironmentLines({ pathEntries: missingPaths, javaHome: missingJava, androidHome: missingAndroid });
	if (lines.length === 0) return before;
	const block = `\n# Added by Clopen Mobile Dev\n${lines.join('\n')}\n`;
	await appendFile(profilePath, block, { encoding: 'utf8', mode: 0o600 });
	return posixStatus(targets, profilePath);
}

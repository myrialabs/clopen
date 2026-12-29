import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { hasAndroidAvdSelection, type AndroidAvdProfile, type AndroidAvdSelection, type MobileDevInspection, type MobileDevToolStatus } from '$shared/types/mobile-dev';
import { LocalCommandRunner } from '../host/runner';
import { tryRun } from '../containers/runtime';
import { resolveBinary } from '../utils/cli';
import { refreshProcessPath } from '../utils/path-enrich';
import { getAndroidSystemImagePackage } from './system-images';
import { getMobileInstallRoot } from './config';
import { resolveAndroidSdkPath, resolveAndroidTool, resolveFlutterSdkPath, resolveJavaToolchain } from './toolchain';

const runner = new LocalCommandRunner();
const PROBE_TIMEOUT_MS = 10_000;

export function parseAvds(output: string): string[] {
	return output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !/^available android virtual devices:?$/i.test(line));
}

export function parseAndroidAvdProfile(name: string, config: string): AndroidAvdProfile {
	const properties = new Map(
		config
			.split(/\r?\n/)
			.map((line) => line.match(/^\s*([^#=]+?)\s*=\s*(.*?)\s*$/))
			.filter((match): match is RegExpMatchArray => match !== null)
			.map((match) => [match[1].trim(), match[2].trim()])
	);
	const deviceId = properties.get('hw.device.name') || null;
	const imagePath = properties.get('image.sysdir.1') || properties.get('target') || '';
	const apiLevel = imagePath.match(/(?:^|[\\/])android-(\d+)(?:[.-][^\\/]+)?(?:[\\/]|$)/)?.[1];
	return { name, deviceId, apiLevel: apiLevel ? Number(apiLevel) : null };
}

export function parseAndroidDevices(output: string): MobileDevInspection['devices'] {
	return output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !/^list of devices attached$/i.test(line))
		.map((line) => {
			const [serial, status, ...details] = line.split(/\s+/);
			const model = details.find((detail) => detail.startsWith('model:'))?.slice('model:'.length) ?? null;
			return { serial, status: status ?? 'unknown', model, emulator: serial.startsWith('emulator-') };
		});
}

export function parseEmulatorAvdName(output: string): string | null {
	return output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0 && line.toUpperCase() !== 'OK') ?? null;
}

export function parseToolVersion(output: string, pattern: RegExp): string | null {
	return output.match(pattern)?.[1] ?? null;
}

export async function getAndroidAvdDownloadSize(apiLevel: number): Promise<{ abi: 'arm64-v8a' | 'x86_64'; downloadSizeBytes: number }> {
	const { abi, downloadSizeBytes } = await getAndroidSystemImagePackage(apiLevel);
	return { abi, downloadSizeBytes };
}

function readVersionFile(path: string | null): string | null {
	if (!path) return null;
	try {
		return readFileSync(path, 'utf8').trim().split(/\r?\n/, 1)[0] || null;
	} catch {
		return null;
	}
}

function directoryNames(path: string | null): string[] {
	if (!path) return [];
	try {
		return readdirSync(path).filter((name) => !name.startsWith('.')).sort().slice(0, 100);
	} catch {
		return [];
	}
}

function androidAvdHome(): string {
	return process.env.ANDROID_AVD_HOME || join(process.env.ANDROID_USER_HOME || join(homedir(), '.android'), 'avd');
}

function readAndroidAvdProfile(name: string): AndroidAvdProfile {
	const avdHome = androidAvdHome();
	const avdIni = join(avdHome, `${name}.ini`);
	let configPaths = [join(avdHome, `${name}.avd`, 'config.ini')];
	try {
		const ini = readFileSync(avdIni, 'utf8');
		const configuredPath = ini.match(/^path=(.+)$/m)?.[1]?.trim();
		if (configuredPath) {
			const androidUserHome = process.env.ANDROID_USER_HOME || join(homedir(), '.android');
			const avdPath = isAbsolute(configuredPath) ? configuredPath : join(androidUserHome, configuredPath);
			configPaths = [join(avdPath, 'config.ini'), ...configPaths];
		}
	} catch {
		// Fall back to the standard AVD directory.
	}
	const configPath = configPaths.find((path) => existsSync(path));
	if (!configPath) return { name, deviceId: null, apiLevel: null };
	try {
		return parseAndroidAvdProfile(name, readFileSync(configPath, 'utf8'));
	} catch {
		return { name, deviceId: null, apiLevel: null };
	}
}

export function isAndroidAvdInstalled(selection: AndroidAvdSelection): boolean {
	const avdHome = androidAvdHome();
	let avdNames: string[];
	try {
		avdNames = readdirSync(avdHome).filter((entry) => entry.endsWith('.ini')).map((entry) => entry.slice(0, -4));
	} catch {
		return false;
	}
	return hasAndroidAvdSelection(avdNames.map(readAndroidAvdProfile), selection);
}

function resolveAndroidStudioPath(): string | null {
	const studio = process.platform === 'darwin'
		? [
			'/Applications/Android Studio.app/Contents/MacOS/studio',
			join(homedir(), 'Applications', 'Android Studio.app', 'Contents', 'MacOS', 'studio')
		]
		: process.platform === 'win32'
			? [process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Android', 'Android Studio', 'bin', 'studio64.exe') : null]
			: ['/opt/android-studio/bin/studio.sh', join(homedir(), 'android-studio', 'bin', 'studio.sh')];
	return [resolveBinary('studio'), ...studio].find((path) => path && existsSync(path)) ?? null;
}

async function run(binary: string | null, args: string[]) {
	if (!binary) return null;
	return tryRun(runner, [binary, ...args], PROBE_TIMEOUT_MS);
}

function toolStatus(path: string | null, version: string | null): MobileDevToolStatus {
	return { installed: path !== null, version, path };
}

export async function inspectMobileDev(): Promise<MobileDevInspection> {
	await refreshProcessPath();
	const managedRoot = getMobileInstallRoot();
	const flutterPath = resolveBinary('flutter');
	const flutterSdkPath = resolveFlutterSdkPath(flutterPath);
	const flutterVersion = readVersionFile(flutterSdkPath ? join(flutterSdkPath, 'version') : null);
	const dartVersion = readVersionFile(flutterSdkPath ? join(flutterSdkPath, 'bin', 'cache', 'dart-sdk', 'version') : null);
	const sdkPath = resolveAndroidSdkPath();
	const adbPath = resolveAndroidTool('adb', sdkPath);
	const emulatorPath = resolveAndroidTool('emulator', sdkPath);
	const androidCliPath = resolveAndroidTool('android', sdkPath) ?? resolveAndroidTool('sdkmanager', sdkPath);
	const java = await resolveJavaToolchain();
	const androidStudioPath = resolveAndroidStudioPath();

	const [adbVersionResult, deviceResult, emulatorVersionResult, avdResult] =
		await Promise.all([
			run(adbPath, ['version']),
			run(adbPath, ['devices', '-l']),
			run(emulatorPath, ['-version']),
			run(emulatorPath, ['-list-avds'])
		]);

	const adbOutput = `${adbVersionResult?.stdout ?? ''}\n${adbVersionResult?.stderr ?? ''}`;
	const emulatorOutput = `${emulatorVersionResult?.stdout ?? ''}\n${emulatorVersionResult?.stderr ?? ''}`;
	const sdkPlatforms = directoryNames(sdkPath ? join(sdkPath, 'platforms') : null).filter((name) => name.startsWith('android-'));
	const sdkBuildTools = directoryNames(sdkPath ? join(sdkPath, 'build-tools') : null);
	const sdkHasComponents =
		sdkPath !== null &&
		['platform-tools', 'platforms', 'build-tools', 'emulator', 'cmdline-tools'].some((directory) =>
			existsSync(join(sdkPath, directory))
		);
	const avds = avdResult?.code === 0 ? parseAvds(avdResult.stdout) : [];

	return {
		installRoot: managedRoot,
		flutter: {
			...toolStatus(flutterPath, flutterVersion),
			path: flutterSdkPath ?? flutterPath,
			dartVersion
		},
		androidCli: toolStatus(androidCliPath, null),
		androidStudio: toolStatus(androidStudioPath, null),
		androidSdk: {
			installed: sdkHasComponents,
			version: null,
			path: sdkPath && existsSync(sdkPath) ? sdkPath : null,
			platforms: sdkPlatforms,
			buildTools: sdkBuildTools
		},
		adb: toolStatus(
			adbPath,
			parseToolVersion(adbOutput, /^Version\s+([^\s]+)/im)
		),
		emulator: {
			...toolStatus(
				emulatorPath,
				parseToolVersion(emulatorOutput, /\bAndroid emulator version\s+([^\s]+)/i)
			),
			avds,
			avdProfiles: avds.map(readAndroidAvdProfile)
		},
		java: toolStatus(java?.path ?? null, java?.version ?? null),
		devices: deviceResult?.code === 0 ? parseAndroidDevices(deviceResult.stdout) : []
	};
}

export async function launchAndroidEmulator(avdName: string): Promise<void> {
	const emulatorPath = resolveAndroidTool('emulator');
	if (!emulatorPath) throw new Error('Android Emulator was not found in the Android SDK.');

	const avdResult = await run(emulatorPath, ['-list-avds']);
	if (!avdResult || avdResult.code !== 0) throw new Error('Could not read the AVD list. Check the Android Emulator installation.');
	if (!parseAvds(avdResult.stdout).includes(avdName)) throw new Error('The selected AVD is no longer available. Refresh the emulator list.');

	const child = Bun.spawn([emulatorPath, '-avd', avdName], {
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore',
		detached: true,
		windowsHide: true
	});
	child.unref();
}

async function findRunningEmulator(avdName: string, adbPath: string): Promise<string | null> {
	const devices = await run(adbPath, ['devices', '-l']);
	if (!devices || devices.code !== 0) return null;

	for (const device of parseAndroidDevices(devices.stdout)) {
		if (!device.emulator || device.status !== 'device') continue;
		const avdResult = await run(adbPath, ['-s', device.serial, 'emu', 'avd', 'name']);
		if (avdResult && parseEmulatorAvdName(avdResult.stdout) === avdName) return device.serial;
	}
	return null;
}

export async function getAndroidEmulatorTarget(avdName: string): Promise<{ serial: string; ready: boolean } | null> {
	const adbPath = resolveAndroidTool('adb');
	if (!adbPath) throw new Error('Android Debug Bridge (adb) was not found in the Android SDK.');
	const serial = await findRunningEmulator(avdName, adbPath);
	if (!serial) return null;
	const bootResult = await run(adbPath, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed']);
	return { serial, ready: bootResult?.code === 0 && bootResult.stdout.trim() === '1' };
}

export async function getAndroidEmulatorStatus(avdName: string): Promise<{ running: boolean; ready: boolean }> {
	const target = await getAndroidEmulatorTarget(avdName);
	return { running: target !== null, ready: target?.ready ?? false };
}

export async function isAndroidEmulatorRunning(): Promise<boolean> {
	const adbPath = resolveAndroidTool('adb');
	if (!adbPath) return false;
	const devices = await run(adbPath, ['devices', '-l']);
	return devices?.code === 0 && parseAndroidDevices(devices.stdout).some((device) => device.emulator && device.status === 'device');
}

export async function stopAndroidEmulator(avdName: string): Promise<void> {
	const adbPath = resolveAndroidTool('adb');
	if (!adbPath) throw new Error('Android Debug Bridge (adb) was not found in the Android SDK.');
	const serial = await findRunningEmulator(avdName, adbPath);
	if (!serial) throw new Error(`Android Emulator ${avdName} is not running.`);
	const result = await run(adbPath, ['-s', serial, 'emu', 'kill']);
	if (!result || result.code !== 0) throw new Error(`Could not stop Android Emulator ${avdName}.`);
}

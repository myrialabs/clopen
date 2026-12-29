export const ANDROID_AVD_API_OPTIONS = [
	{ apiLevel: 35, label: 'Android 15 (API 35)' },
	{ apiLevel: 36, label: 'Android 16 (API 36)' },
	{ apiLevel: 37, label: 'Android 17 (API 37)' }
] as const;

export const ANDROID_AVD_DEVICE_OPTIONS = [
	{ deviceId: 'pixel_8', label: 'Pixel 8' },
	{ deviceId: 'pixel_8_pro', label: 'Pixel 8 Pro' },
	{ deviceId: 'pixel_10', label: 'Pixel 10' },
	{ deviceId: 'pixel_10_pro_xl', label: 'Pixel 10 Pro XL' },
	{ deviceId: 'pixel_tablet', label: 'Pixel Tablet' }
] as const;

export type AndroidAvdSelection = {
	apiLevel: (typeof ANDROID_AVD_API_OPTIONS)[number]['apiLevel'];
	deviceId: (typeof ANDROID_AVD_DEVICE_OPTIONS)[number]['deviceId'];
};

export interface AndroidAvdProfile {
	name: string;
	deviceId: string | null;
	apiLevel: number | null;
}

export function hasAndroidAvdSelection(profiles: readonly AndroidAvdProfile[], selection: AndroidAvdSelection): boolean {
	return profiles.some((profile) => profile.deviceId === selection.deviceId && profile.apiLevel === selection.apiLevel);
}

export const DEFAULT_ANDROID_AVD: AndroidAvdSelection = { apiLevel: 37, deviceId: 'pixel_8' };

export function getAndroidAvdName(selection: AndroidAvdSelection): string {
	return `Clopen_${selection.deviceId}_API_${selection.apiLevel}`;
}

export function getAndroidAvdLabel(selection: AndroidAvdSelection): string {
	const device = ANDROID_AVD_DEVICE_OPTIONS.find((option) => option.deviceId === selection.deviceId);
	const api = ANDROID_AVD_API_OPTIONS.find((option) => option.apiLevel === selection.apiLevel);
	return `${device?.label ?? selection.deviceId} · ${api?.label ?? `API ${selection.apiLevel}`}`;
}

export interface MobileDevToolStatus {
	installed: boolean;
	version: string | null;
	path: string | null;
}

export interface MobileDevInspection {
	installRoot: string | null;
	flutter: MobileDevToolStatus & { dartVersion: string | null };
	androidCli: MobileDevToolStatus;
	androidStudio: MobileDevToolStatus;
	androidSdk: MobileDevToolStatus & { platforms: string[]; buildTools: string[] };
	adb: MobileDevToolStatus;
	emulator: MobileDevToolStatus & { avds: string[]; avdProfiles: AndroidAvdProfile[] };
	java: MobileDevToolStatus;
	devices: Array<{ serial: string; status: string; model: string | null; emulator: boolean }>;
}

export interface MobileFvmVersion {
	name: string;
	flutterVersion: string;
	dartVersion: string | null;
	directory: string;
	isSetup: boolean;
}

export interface MobileFvmRelease {
	version: string;
	channel: string;
	releaseDate: string | null;
}

export interface MobileFvmState {
	installed: boolean;
	path: string | null;
	cachePath: string | null;
	globalVersion: string | null;
	versions: MobileFvmVersion[];
	availableVersions: MobileFvmRelease[];
}

export interface MobileFlutterProjectScan {
	projectId: string | null;
	projectName: string;
	isFlutterProject: boolean;
	flutterConstraint: string | null;
	dartConstraint: string | null;
	makeTargets: string[];
}

export interface MobileDevEnvironmentStatus {
	supported: boolean;
	configured: boolean;
	canConfigure: boolean;
	target: string | null;
	javaPath: string | null;
	javaFromSystem: boolean;
	missingEntries: string[];
}

export type MobileDevEnvironmentTarget = 'android' | 'flutter' | 'fvm' | 'all';

export type MobileFlutterRunStatus = 'running' | 'stopping' | 'exited' | 'failed';
export type MobileFlutterCommandAction = 'run' | 'doctor' | 'licenses' | 'clean' | 'pub-get' | 'analyze';
export type MobileLogcatStatus = 'running' | 'stopping' | 'stopped' | 'failed';

export interface MobileFlutterRunOutput {
	sequence: number;
	data: string;
}

export interface MobileFlutterRunSnapshot {
	sessionId: string;
	action: MobileFlutterCommandAction;
	status: MobileFlutterRunStatus;
	command: string;
	exitCode: number | null;
	output: MobileFlutterRunOutput[];
	nextSequence: number;
	truncated: boolean;
}

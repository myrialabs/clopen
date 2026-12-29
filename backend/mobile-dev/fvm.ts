import { existsSync, realpathSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import type { MobileFvmRelease, MobileFvmState, MobileFvmVersion } from '$shared/types/mobile-dev';
import { getMobileInstallRoot } from './config';
import { resolveBinary } from '../utils/cli';
import { refreshProcessPath } from '../utils/path-enrich';

interface FvmContext {
	context?: {
		globalCacheLink?: string;
		versionsCachePath?: string;
	};
}

interface FvmListPayload {
	versions?: Array<{
		name?: unknown;
		directory?: unknown;
		flutterSdkVersion?: unknown;
		dartSdkVersion?: unknown;
		isSetup?: unknown;
	}>;
}

interface FvmReleasePayload {
	versions?: Array<{ version?: unknown; channel?: unknown; release_date?: unknown }>;
}

function findManagedFvmBinary(directory: string, executable: string, depth = 0): string | null {
	if (depth > 5) return null;
	try {
		const entries = readdirSync(directory, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isFile() && entry.name.toLowerCase() === executable.toLowerCase()) return join(directory, entry.name);
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const found = findManagedFvmBinary(join(directory, entry.name), executable, depth + 1);
			if (found) return found;
		}
	} catch {
		return null;
	}
	return null;
}

function managedFvmPath(): string | null {
	const root = getMobileInstallRoot();
	if (!root) return null;
	const executable = process.platform === 'win32' ? 'fvm.exe' : 'fvm';
	return findManagedFvmBinary(join(root, 'fvm-runtime'), executable) ?? join(root, 'bin', executable);
}

export function resolveFvmBinary(): string | null {
	const onPath = resolveBinary('fvm');
	if (onPath) return onPath;
	const managed = managedFvmPath();
	if (managed && existsSync(managed)) return managed;
	if (process.platform === 'linux') {
		const userInstall = join(homedir(), 'fvm', 'bin', 'fvm');
		if (existsSync(userInstall)) return userInstall;
	}
	return null;
}

export function getFvmEnvironment(binary: string): Record<string, string> {
	const root = getMobileInstallRoot();
	const managed = managedFvmPath();
	if (root && managed && existsSync(managed) && realpathSync(binary) === realpathSync(managed)) {
		return { FVM_CACHE_PATH: join(root, 'fvm-cache') };
	}
	return {};
}

async function runFvm(args: string[], binary = resolveFvmBinary(), forwardOutput = false): Promise<{ stdout: string; stderr: string }> {
	if (!binary) throw new Error('FVM is not installed.');
	const child = Bun.spawn([binary, ...args], {
		cwd: tmpdir(),
		env: { ...process.env, ...getFvmEnvironment(binary) },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe'
	});
	const read = async (stream: ReadableStream<Uint8Array>, destination: NodeJS.WriteStream): Promise<string> => {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let output = '';
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				const chunk = decoder.decode(value, { stream: true });
				output += chunk;
				if (forwardOutput) destination.write(chunk);
			}
			const tail = decoder.decode();
			output += tail;
			if (forwardOutput && tail) destination.write(tail);
		} finally {
			reader.releaseLock();
		}
		return output;
	};
	const [stdout, stderr, code] = await Promise.all([
		read(child.stdout, process.stdout),
		read(child.stderr, process.stderr),
		child.exited
	]);
	if (code !== 0) throw new Error(stderr.trim() || stdout.trim() || `FVM exited with status ${code}.`);
	return { stdout, stderr };
}

function parseJsonObject(output: string): Record<string, unknown> {
	const start = output.indexOf('{');
	if (start < 0) throw new Error('FVM returned an unreadable response.');
	return JSON.parse(output.slice(start)) as Record<string, unknown>;
}

export function parseFvmVersions(output: string): MobileFvmVersion[] {
	const payload = parseJsonObject(output) as FvmListPayload;
	return (payload.versions ?? [])
		.filter((entry): entry is typeof entry & { name: string; directory: string } =>
			typeof entry.name === 'string' && typeof entry.directory === 'string'
		)
		.map((entry) => ({
			name: entry.name,
			directory: entry.directory,
			flutterVersion: typeof entry.flutterSdkVersion === 'string' ? entry.flutterSdkVersion : entry.name,
			dartVersion: typeof entry.dartSdkVersion === 'string' ? entry.dartSdkVersion : null,
			isSetup: entry.isSetup === true
		}))
		.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export function parseFvmReleases(output: string): MobileFvmRelease[] {
	const payload = parseJsonObject(output) as FvmReleasePayload;
	const releases = (payload.versions ?? [])
		.filter((entry): entry is typeof entry & { version: string; channel: string } =>
			typeof entry.version === 'string' && typeof entry.channel === 'string'
		)
		.map((entry) => ({
			version: entry.version,
			channel: entry.channel,
			releaseDate: typeof entry.release_date === 'string' ? entry.release_date : null
		}));
	const unique = new Map<string, MobileFvmRelease>();
	for (const release of releases) unique.set(`${release.channel}:${release.version}`, release);
	return [...unique.values()];
}

function resolveActiveVersion(context: FvmContext, versions: MobileFvmVersion[]): string | null {
	const link = context.context?.globalCacheLink;
	if (!link) return null;
	try {
		const target = resolve(realpathSync(link));
		return versions.find((version) => resolve(version.directory) === target)?.name ?? (basename(target) || null);
	} catch {
		return null;
	}
}

export async function inspectFvm(): Promise<MobileFvmState> {
	await refreshProcessPath();
	const binary = resolveFvmBinary();
	if (!binary) return { installed: false, path: null, cachePath: null, globalVersion: null, versions: [], availableVersions: [] };

	const releasesTask = runFvm(['api', 'releases', '--compress'], binary)
		.then((result) => parseFvmReleases(result.stdout))
		.catch(() => []);
	const [list, context, availableVersions] = await Promise.all([
		runFvm(['api', 'list', '--skip-size-calculation', '--compress'], binary),
		runFvm(['api', 'context', '--compress'], binary),
		releasesTask
	]);
	const versions = parseFvmVersions(list.stdout);
	const contextPayload = parseJsonObject(context.stdout) as FvmContext;
	const globalVersion = resolveActiveVersion(contextPayload, versions);
	const cachePath = contextPayload.context?.versionsCachePath ??
		(contextPayload.context?.globalCacheLink ? dirname(contextPayload.context.globalCacheLink) : null);
	return { installed: true, path: binary, cachePath, globalVersion, versions, availableVersions };
}

export async function setFvmGlobalVersion(version: string): Promise<string> {
	if (!/^(?:stable|beta|dev|\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/.test(version)) {
		throw new Error('Enter a Flutter release version or stable, beta, or dev.');
	}
	const state = await inspectFvm();
	if (!state.installed) throw new Error('Install FVM before switching Flutter versions.');
	if (!state.versions.some((entry) => entry.name === version)) throw new Error(`Flutter ${version} is not installed in FVM yet.`);
	const binary = state.path;
	if (!binary) throw new Error('FVM executable was not found.');
	await runFvm(['global', version], binary);
	return version;
}

export async function runFvmInstall(version: string): Promise<void> {
	if (!/^(?:stable|beta|dev|\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/.test(version)) {
		throw new Error('Enter a Flutter release version or stable, beta, or dev.');
	}
	await refreshProcessPath();
	const binary = resolveFvmBinary();
	if (!binary) throw new Error('Install FVM before installing Flutter versions.');
	await runFvm(['install', version], binary, true);
}

export async function removeFvmVersion(version: string): Promise<string> {
	if (!version || version.length > 80) throw new Error('Select an installed Flutter version to uninstall.');
	const state = await inspectFvm();
	if (!state.installed || !state.path) throw new Error('Install FVM before uninstalling Flutter versions.');
	const installedVersion = state.versions.find((entry) => entry.name === version);
	if (!installedVersion) throw new Error(`Flutter ${version} is not installed in FVM.`);
	if (state.globalVersion === installedVersion.name) {
		throw new Error('Set a different global Flutter version before uninstalling this SDK.');
	}
	await runFvm(['remove', installedVersion.name], state.path);
	return installedVersion.name;
}

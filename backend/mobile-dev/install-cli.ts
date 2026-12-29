import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { ANDROID_AVD_API_OPTIONS, ANDROID_AVD_DEVICE_OPTIONS, getAndroidAvdLabel, getAndroidAvdName, type AndroidAvdSelection } from '$shared/types/mobile-dev';
import { getMobileInstallRoot } from './config';
import { getAndroidSystemImagePackage } from './system-images';
import { runFvmInstall } from './fvm';
import { resolveAndroidSdkPath, resolveAndroidTool, resolveJavaToolchain } from './toolchain';

type Component = 'java-archive' | 'android-cli' | 'android-sdk' | 'android-avd' | 'fvm-archive' | 'fvm-version';
let activeStaging: string | null = null;

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
	process.once(signal, () => {
		if (activeStaging) rmSync(activeStaging, { recursive: true, force: true });
		process.exit(signal === 'SIGINT' ? 130 : 143);
	});
}

function log(line: string): void {
	process.stdout.write(`${line}\n`);
}

function fail(message: string): never {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ['KB', 'MB', 'GB'];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

function formatDuration(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function hashLabel(algorithm: string): string {
	return algorithm === 'sha256' ? 'SHA-256' : algorithm.toUpperCase();
}

const PROGRESS_INTERVAL_MS = 1000;

async function download(url: string, target: string, expected: string, algorithm = 'sha256'): Promise<void> {
	log(`Downloading ${basename(target)}...`);
	const response = await fetch(url);
	if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${url}`);
	const total = Number(response.headers.get('content-length')) || 0;
	const hash = createHash(algorithm);
	const writer = Bun.file(target).writer();
	const reader = response.body.getReader();
	const startedAt = Date.now();
	let received = 0;
	let lastReport = startedAt;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			hash.update(value);
			await writer.write(value);
			received += value.byteLength;
			const now = Date.now();
			if (now - lastReport < PROGRESS_INTERVAL_MS) continue;
			lastReport = now;
			const elapsed = (now - startedAt) / 1000;
			const speed = elapsed > 0 ? received / elapsed : 0;
			const percent = total > 0 ? ` ${Math.min(100, Math.floor((received / total) * 100))}% ·` : '';
			const size = total > 0 ? `${formatBytes(received)} / ${formatBytes(total)}` : formatBytes(received);
			log(`Downloading${percent} ${size} · ${formatBytes(speed)}/s`);
		}
		await writer.end();
	} catch (error) {
		try { await writer.end(); } catch { /* ignore */ }
		rmSync(target, { force: true });
		throw error;
	} finally {
		reader.releaseLock();
	}
	const actual = hash.digest('hex');
	if (actual.toLowerCase() !== expected.toLowerCase()) {
		rmSync(target, { force: true });
		throw new Error(`${hashLabel(algorithm)} verification failed for ${basename(target)}.`);
	}
	log(`Downloaded ${formatBytes(received)} in ${formatDuration(Date.now() - startedAt)} · ${hashLabel(algorithm)} verified`);
}

async function extract(archive: string, destination: string): Promise<void> {
	mkdirSync(destination, { recursive: true });
	const proc = Bun.spawn(['tar', '-xf', archive, '-C', destination], {
		stdin: 'ignore',
		stdout: 'inherit',
		stderr: 'inherit'
	});
	if ((await proc.exited) !== 0) throw new Error(`Could not extract ${basename(archive)}.`);
}

function powerShellQuote(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

async function extractWindowsZip(archive: string, destination: string): Promise<void> {
	if (process.platform !== 'win32') throw new Error('ZIP extraction helper is only available on Windows.');
	mkdirSync(destination, { recursive: true });
	const script = `Expand-Archive -LiteralPath ${powerShellQuote(archive)} -DestinationPath ${powerShellQuote(destination)} -Force`;
	const encoded = Buffer.from(script, 'utf16le').toString('base64');
	const proc = Bun.spawn(['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
		stdin: 'ignore',
		stdout: 'inherit',
		stderr: 'inherit'
	});
	if ((await proc.exited) !== 0) throw new Error(`Could not extract ${basename(archive)}.`);
}

function findArchiveFile(root: string, fileName: string): string | null {
	try {
		const entries = readdirSync(root, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase()) return join(root, entry.name);
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const found = findArchiveFile(join(root, entry.name), fileName);
			if (found) return found;
		}
	} catch {
		return null;
	}
	return null;
}

function findArchiveDirectory(root: string): string | null {
	try {
		const entry = readdirSync(root, { withFileTypes: true }).find((candidate) => candidate.isDirectory());
		return entry ? join(root, entry.name) : null;
	} catch {
		return null;
	}
}

async function fvmRelease(): Promise<{ version: string; url: string; sha256: string; fileName: string }> {
	const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : null;
	const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch === 'riscv64' ? 'riscv64' : process.arch === 'arm' ? 'arm' : null;
	if (!platform || !arch || (platform === 'macos' && arch !== 'x64' && arch !== 'arm64') || (platform === 'windows' && arch !== 'x64' && arch !== 'arm64')) {
		throw new Error(`FVM archive install is not available for ${process.platform}/${process.arch}.`);
	}
	const response = await fetch('https://api.github.com/repos/btwld/fvm/releases/latest', {
		headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Clopen-Mobile-Dev' }
	});
	if (!response.ok) throw new Error(`FVM release list unavailable (${response.status}).`);
	const release = await response.json() as {
		tag_name?: string;
		assets?: Array<{ name?: string; browser_download_url?: string; digest?: string | null }>;
	};
	const version = release.tag_name?.replace(/^v/, '') ?? '';
	if (!version) throw new Error('FVM release version was not published.');
	const archiveExtension = platform === 'windows' ? '.zip' : '.tar.gz';
	const fileName = `fvm-${version}-${platform}-${arch}${archiveExtension}`;
	const asset = release.assets?.find((candidate) => candidate.name === fileName);
	const sha256 = asset?.digest?.match(/^sha256:([a-f\d]{64})$/i)?.[1];
	if (!asset?.browser_download_url || !sha256) throw new Error(`Official FVM ${platform}/${arch} archive or SHA-256 digest was not published.`);
	return { version, url: asset.browser_download_url, sha256, fileName };
}

async function installManagedFvm(installRoot: string, staging: string): Promise<void> {
	if (!isAbsolute(installRoot)) throw new Error('Managed FVM archive install requires an absolute install folder.');
	const release = await fvmRelease();
	const archive = join(staging, release.fileName);
	log(`FVM ${release.version} · download · SHA-256 check`);
	await download(release.url, archive, release.sha256);
	log(`Extracting ${release.fileName}...`);
	const unpacked = join(staging, 'unpacked-fvm');
	if (process.platform === 'win32') await extractWindowsZip(archive, unpacked);
	else await extract(archive, unpacked);
	const executable = process.platform === 'win32' ? 'fvm.exe' : 'fvm';
	if (!findArchiveFile(unpacked, executable)) throw new Error(`FVM archive extracted without ${executable}.`);
	const target = join(installRoot, 'fvm-runtime');
	if (existsSync(target)) throw new Error(`FVM target already exists: ${target}`);
	log(`Installing FVM to ${target}...`);
	mkdirSync(dirname(target), { recursive: true });
	cpSync(unpacked, target, { recursive: true, force: false, errorOnExist: true });
	log(`FVM ${release.version} installed to ${target}`);
}

async function jdkRelease(): Promise<{ url: string; sha256: string; version: string; fileName: string }> {
	const os = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux';
	const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x64' : null;
	if (!arch) throw new Error(`Temurin JDK 17 is not available for ${process.platform}/${process.arch}.`);
	const query = new URLSearchParams({ architecture: arch, heap_size: 'normal', image_type: 'jdk', jvm_impl: 'hotspot', os, vendor: 'eclipse', page_size: '1' });
	const response = await fetch(`https://api.adoptium.net/v3/assets/feature_releases/17/ga?${query}`);
	if (!response.ok) throw new Error(`Temurin release list unavailable (${response.status}).`);
	const releases = (await response.json()) as Array<{
		version_data?: { semver?: string };
		binaries?: Array<{ package?: { name?: string; link?: string; checksum?: string } }>;
	}>;
	const archiveExtension = process.platform === 'win32' ? '.zip' : '.tar.gz';
	const pkg = releases[0]?.binaries?.map((binary) => binary.package)
		.find((candidate) => candidate?.link && candidate.checksum && candidate.name?.toLowerCase().endsWith(archiveExtension));
	if (!pkg?.link || !pkg.checksum) throw new Error('Temurin JDK 17 archive or SHA-256 was not published for this platform.');
	return {
		url: pkg.link,
		sha256: pkg.checksum,
		version: releases[0]?.version_data?.semver ?? '17',
	fileName: basename(pkg.name ?? basename(new URL(pkg.link).pathname))
	};
}

async function installManagedJava(installRoot: string, staging: string): Promise<void> {
	if (!isAbsolute(installRoot)) throw new Error('Managed Temurin archive install requires an absolute install folder.');
	const release = await jdkRelease();
	const archive = join(staging, release.fileName);
	log(`Temurin JDK ${release.version} · download · SHA-256 check`);
	await download(release.url, archive, release.sha256);
	log(`Extracting ${release.fileName}...`);
	const unpacked = join(staging, 'unpacked-jdk');
	if (process.platform === 'win32') await extractWindowsZip(archive, unpacked);
	else await extract(archive, unpacked);
	const source = findArchiveDirectory(unpacked);
	if (!source) throw new Error('JDK archive extracted without a JDK directory.');
	const target = join(installRoot, 'jdk', '17');
	if (existsSync(target)) throw new Error(`JDK target already exists: ${target}`);
	log(`Installing JDK to ${target}...`);
	mkdirSync(dirname(target), { recursive: true });
	cpSync(source, target, { recursive: true, force: false, errorOnExist: true });
	log(`JDK ${release.version} installed to ${target}`);
}

function androidCliPlatform(): string {
	if (process.platform === 'darwin' && process.arch === 'arm64') return 'darwin_arm64';
	if (process.platform === 'darwin' && process.arch === 'x64') return 'darwin_x86_64';
	if (process.platform === 'linux' && process.arch === 'arm64') return 'linux_arm64';
	if (process.platform === 'linux' && process.arch === 'x64') return 'linux_x86_64';
	if (process.platform === 'win32' && process.arch === 'x64') return 'windows_x86_64';
	throw new Error(`Android CLI install is not available for ${process.platform}/${process.arch}.`);
}

async function installAndroidCli(staging: string, installRoot: string): Promise<void> {
	const platform = androidCliPlatform();
	const executable = process.platform === 'win32' ? 'android.exe' : 'android';
	const url = `https://dl.google.com/android/cli/latest/${platform}/${executable}`;
	const probe = await fetch(url, { method: 'HEAD' });
	const md5Base64 = probe.headers.get('x-goog-hash')?.match(/(?:^|,)\s*md5=([^,]+)/)?.[1];
	if (!probe.ok || !md5Base64) throw new Error('Google did not provide an Android CLI checksum; install paused.');
	const md5 = Buffer.from(md5Base64, 'base64').toString('hex');
	const tempBinary = join(staging, executable);
	log('Android CLI · download · Google-hosted MD5 check');
	await download(url, tempBinary, md5, 'md5');
	const sdkToolsBin = join(resolveAndroidSdkPath(installRoot), 'cmdline-tools', 'latest', 'bin');
	const target = join(sdkToolsBin, executable);
	mkdirSync(sdkToolsBin, { recursive: true });
	if (existsSync(target)) throw new Error(`Android CLI target already exists: ${target}`);
	renameSync(tempBinary, target);
	if (process.platform !== 'win32') await Bun.spawn(['chmod', '755', target]).exited;
	log(`Android CLI installed to ${target}`);
}

async function installAndroidSdk(installRoot: string): Promise<void> {
	if (!process.argv.includes('--accept-licenses')) throw new Error('Accept the Android SDK licenses in Mobile Dev before installing packages.');
	const sdk = resolveAndroidSdkPath(installRoot);
	mkdirSync(sdk, { recursive: true });
	log(`Target Android SDK: ${sdk}`);
	const android = join(sdk, 'cmdline-tools', 'latest', 'bin', process.platform === 'win32' ? 'android.exe' : 'android');
	const androidCommand = existsSync(android) ? android : resolveAndroidTool('android', sdk);
	const sdkmanager = resolveAndroidTool('sdkmanager', sdk);
	if (!androidCommand && !sdkmanager) throw new Error('Android SDK Command-line Tools were not found. Install the command-line tools first.');
	const packages = ['cmdline-tools/latest', 'platform-tools', 'emulator', 'platforms/android-37', 'build-tools/36.0.0'];
	const argv = androidCommand
		? [androidCommand, '--no-metrics', `--sdk=${sdk}`, 'sdk', 'install', ...packages]
		: [sdkmanager!, `--sdk_root=${sdk}`, 'cmdline-tools;latest', 'platform-tools', 'emulator', 'platforms;android-37', 'build-tools;36.0.0'];
	const java = await resolveJavaToolchain();
	const proc = Bun.spawn(argv, { stdin: 'pipe', stdout: 'inherit', stderr: 'inherit', env: { ...process.env, ...(java ? { JAVA_HOME: java.home } : {}) } });
	proc.stdin.write(`${Array(32).fill('y').join('\n')}\n`);
	proc.stdin.end();
	if ((await proc.exited) !== 0) throw new Error('Android SDK package installation failed. Review Android CLI output.');
	log('Android SDK command-line tools, platform-tools, emulator, Android 17 Platform, and Build Tools installed.');
}

// sdkmanager downloads packages into temp folders under the SDK root without
// emitting progress lines when stdout isn't a TTY, so report the bytes written
// to those temp folders ourselves while the child process runs.
function activeDownloadBytes(sdk: string, sinceMs: number): number {
	const roots = [join(sdk, '.sdk', 'arch'), join(sdk, '.temp'), join(sdk, '.downloadIntermediates')];
	let total = 0;
	const walk = (dir: string): void => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.isFile()) continue;
			try {
				const stat = statSync(full);
				if (stat.mtimeMs >= sinceMs) total += stat.size;
			} catch { /* file vanished between listing and stat */ }
		}
	};
	for (const root of roots) walk(root);
	return total;
}

async function installAndroidAvd(installRoot: string): Promise<void> {
	if (!process.argv.includes('--accept-licenses')) throw new Error('Accept the Android SDK licenses in Mobile Dev before installing a virtual device.');
	const apiLevel = Number(process.argv[4]);
	const deviceId = process.argv[5];
	const api = ANDROID_AVD_API_OPTIONS.find((option) => option.apiLevel === apiLevel);
	const device = ANDROID_AVD_DEVICE_OPTIONS.find((option) => option.deviceId === deviceId);
	if (!api || !device) throw new Error('Choose a supported Android API and device profile in Mobile Dev.');
	const selection: AndroidAvdSelection = { apiLevel: api.apiLevel, deviceId: device.deviceId };
	const avdName = getAndroidAvdName(selection);
	const avdLabel = getAndroidAvdLabel(selection);
	const sdk = resolveAndroidSdkPath(installRoot);
	const emulatorName = process.platform === 'win32' ? 'emulator.exe' : 'emulator';
	const emulatorPath = join(sdk, 'emulator', emulatorName);
	const sdkmanager = resolveAndroidTool('sdkmanager', sdk);
	const avdmanager = resolveAndroidTool('avdmanager', sdk);
	const emulator = existsSync(emulatorPath) ? emulatorPath : Bun.which('emulator');
	if (!sdkmanager || !avdmanager || !emulator) throw new Error('Install Android Command-line Tools and Android Emulator from the Android tab first.');

	const avdList = Bun.spawn([emulator, '-list-avds'], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' });
	const [avdOutput, avdExitCode] = await Promise.all([new Response(avdList.stdout).text(), avdList.exited]);
	if (avdExitCode !== 0) throw new Error('Could not check existing Android virtual devices.');
	if (avdOutput.split(/\r?\n/).some((line) => line.trim() === avdName)) {
		throw new Error(`${avdName} already exists. Select it from the emulator list.`);
	}

	const { packagePath: systemImage, downloadSizeBytes } = await getAndroidSystemImagePackage(selection.apiLevel);
	const java = await resolveJavaToolchain();
	const env = { ...process.env, ...(java ? { JAVA_HOME: java.home } : {}), ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };
	log(`Downloading ${avdLabel} system image...`);
	const startedAt = Date.now();
	const packageInstall = Bun.spawn([sdkmanager, `--sdk_root=${sdk}`, systemImage], {
		stdin: 'pipe', stdout: 'inherit', stderr: 'inherit', env
	});
	packageInstall.stdin.write(`${Array(32).fill('y').join('\n')}\n`);
	packageInstall.stdin.end();
	let lastBytes = 0;
	let lastReport = startedAt;
	let announcedExtract = false;
	const progress = setInterval(() => {
		const now = Date.now();
		const bytes = activeDownloadBytes(sdk, startedAt - 10_000);
		if (bytes > 0) {
			const elapsed = (now - lastReport) / 1000;
			const speed = elapsed > 0 ? Math.max(0, bytes - lastBytes) / elapsed : 0;
			lastBytes = Math.max(lastBytes, bytes);
			const percent = downloadSizeBytes > 0 ? ` (${Math.min(100, Math.floor((bytes / downloadSizeBytes) * 100))}%)` : '';
			const size = downloadSizeBytes > 0 ? `${formatBytes(bytes)} / ${formatBytes(downloadSizeBytes)}` : formatBytes(bytes);
			log(`Downloading system image... ${size}${percent} · ${formatBytes(speed)}/s`);
			lastReport = now;
			return;
		}
		if (lastBytes > 0 && !announcedExtract) {
			announcedExtract = true;
			log(`Downloaded ${formatBytes(lastBytes)} in ${formatDuration(now - startedAt)}. Extracting system image...`);
		}
	}, PROGRESS_INTERVAL_MS);
	let packageExitCode = 1;
	try {
		packageExitCode = await packageInstall.exited;
	} finally {
		clearInterval(progress);
	}
	if (packageExitCode !== 0) throw new Error('Android system image installation failed. Review Android CLI output.');

	log(`Creating ${avdName}...`);
	const avdCreate = Bun.spawn([
		avdmanager, 'create', 'avd', '-n', avdName,
		'-k', systemImage, '-d', selection.deviceId
	], { stdin: 'pipe', stdout: 'inherit', stderr: 'inherit', env });
	avdCreate.stdin.write('no\n');
	avdCreate.stdin.end();
	if ((await avdCreate.exited) !== 0) throw new Error('Android virtual device creation failed. Review Android CLI output.');
	log(`${avdLabel} is ready in the emulator list.`);
}

async function installFvmVersion(): Promise<void> {
	const version = process.argv[4] ?? '';
	log(`Installing Flutter ${version} through FVM`);
	await runFvmInstall(version);
	log(`Flutter ${version} is cached in FVM.`);
}

async function main(): Promise<void> {
	const component = process.argv[2] as Component | undefined;
	const staging = mkdtempSync(join(tmpdir(), 'clopen-mobile-'));
	activeStaging = staging;
	try {
		switch (component) {
			case 'java-archive': await installManagedJava(process.argv[3] ?? '', staging); break;
			case 'android-cli': await installAndroidCli(staging, process.argv[3] || getMobileInstallRoot()); break;
			case 'android-sdk': await installAndroidSdk(process.argv[3] || getMobileInstallRoot()); break;
			case 'android-avd': await installAndroidAvd(process.argv[3] || getMobileInstallRoot()); break;
			case 'fvm-archive': await installManagedFvm(process.argv[3] ?? '', staging); break;
			case 'fvm-version': await installFvmVersion(); break;
			default: throw new Error('Unknown mobile tool install target.');
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
		activeStaging = null;
	}
}

if (import.meta.main) main().catch((error) => fail(error instanceof Error ? error.message : String(error)));

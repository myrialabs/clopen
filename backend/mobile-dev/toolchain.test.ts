import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LocalCommandRunner, type RunResult } from '../host/runner';

let root = '';
const binaries = new Map<string, string>();
const responses = new Map<string, RunResult>();
mock.module('../utils/cli', () => ({
	resolveBinary: (name: string) => binaries.get(name) ?? null,
	resolveBinaryWithRefresh: async (name: string) => binaries.get(name) ?? null
}));
mock.module('../utils/path-enrich', () => ({ refreshProcessPath: async () => {} }));
mock.module('./config', () => ({ getMobileInstallRoot: () => root }));

const { javaHomeFromPath, resolveJavaToolchain, resolveAndroidTool, resolveFlutterSdkPath } =
	await import('./toolchain');
const { inspectMobileDev } = await import('./service');
const { getFvmEnvironment, resolveFvmBinary } = await import('./fvm');
const { makeRunEnvironment } = await import('./flutter-run');
const { getToolStatus } = await import('../engine/install-recipes');
const originalJavaHome = process.env.JAVA_HOME;
const originalAndroidHome = process.env.ANDROID_HOME;
const originalAndroidRoot = process.env.ANDROID_SDK_ROOT;
let probe: ReturnType<typeof spyOn<LocalCommandRunner, 'run'>>;

function file(path: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, '');
	return path;
}

function jdk(home: string): string {
	file(join(home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac'));
	return file(join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'));
}

const javaVersion = { code: 0, stdout: '', stderr: 'openjdk version "17.0.9"' };
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'clopen-mobile-toolchain-'));
	binaries.clear();
	responses.clear();
	delete process.env.JAVA_HOME;
	process.env.ANDROID_HOME = join(root, 'android-sdk');
	delete process.env.ANDROID_SDK_ROOT;
	probe = spyOn(LocalCommandRunner.prototype, 'run').mockImplementation(
		async (argv) => responses.get(argv[0]) ?? { code: 1, stdout: '', stderr: 'not installed' }
	);
});
afterEach(() => {
	probe.mockRestore();
	for (const [name, value] of [
		['JAVA_HOME', originalJavaHome],
		['ANDROID_HOME', originalAndroidHome],
		['ANDROID_SDK_ROOT', originalAndroidRoot]
	]) {
		if (value === undefined) delete process.env[name!];
		else process.env[name!] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

describe('shared Mobile Dev toolchain', () => {
	test('fresh Android CLI installation is recognized by inspection and Stack', async () => {
		const executable = process.platform === 'win32' ? 'android.exe' : 'android';
		const cli = file(join(root, 'android-sdk', 'cmdline-tools', 'latest', 'bin', executable));
		expect(resolveAndroidTool('android')).toBe(cli);
		expect((await inspectMobileDev()).androidCli).toMatchObject({ installed: true, path: cli });
		expect(await getToolStatus('mobile-android-cli')).toMatchObject({ installed: true, source: cli });
	});

	test('managed JDK fallback reports the same status through inspection and Stack', async () => {
		const home = join(root, 'jdk', '17', process.platform === 'darwin' ? 'Contents/Home' : '');
		const binary = jdk(home);
		responses.set(binary, javaVersion);
		expect(await resolveJavaToolchain()).toMatchObject({ path: binary, home: realpathSync(home) });
		expect((await inspectMobileDev()).java).toMatchObject({ installed: true, path: binary, version: '17.0.9' });
		expect(await getToolStatus('mobile-java')).toMatchObject({ installed: true, source: binary, version: '17.0.9' });
	});

	test('does not report a failed Java probe or a launcher without a JDK as installed', async () => {
		const home = join(root, 'broken-jdk');
		binaries.set('java', jdk(home));
		expect(await resolveJavaToolchain()).toBeNull();
		expect((await inspectMobileDev()).java.installed).toBe(false);
		expect((await getToolStatus('mobile-java')).installed).toBe(false);
	});

	test('resolves Java and Flutter symlinks to their actual SDK roots', () => {
		const java = jdk(join(root, 'host-jdk'));
		const link = join(root, 'java-link');
		symlinkSync(java, link);
		expect(javaHomeFromPath(link)).toBe(realpathSync(join(root, 'host-jdk')));
		const flutter = file(join(root, 'host-flutter', 'bin', 'flutter'));
		const flutterLink = join(root, 'flutter-link');
		symlinkSync(flutter, flutterLink);
		expect(resolveFlutterSdkPath(flutterLink)).toBe(realpathSync(join(root, 'host-flutter')));
	});

	test.skipIf(process.platform !== 'darwin')(
		'prefers the macOS launcher while passing the actual JDK home to Flutter',
		async () => {
			const home = join(root, 'system-jdk');
			jdk(home);
			responses.set('/usr/libexec/java_home', { code: 0, stdout: home, stderr: '' });
			responses.set('/usr/bin/java', javaVersion);
			expect(await resolveJavaToolchain()).toMatchObject({ path: '/usr/bin/java', home, fromSystem: true });
			const env = await makeRunEnvironment(await inspectMobileDev(), '/usr/bin/make', null);
			expect(env.JAVA_HOME).toBe(home);
			expect(javaHomeFromPath('/usr/bin/java')).toBeNull();
		}
	);

	test('archive FVM management and Flutter Run share the managed cache', async () => {
		const executable = process.platform === 'win32' ? 'fvm.exe' : 'fvm';
		const fvm = file(join(root, 'fvm-runtime', 'bin', executable));
		expect(resolveFvmBinary()).toBe(fvm);
		expect(getFvmEnvironment(fvm)).toEqual({ FVM_CACHE_PATH: join(root, 'fvm-cache') });
		const env = await makeRunEnvironment(await inspectMobileDev(), fvm, fvm);
		expect(env.FVM_CACHE_PATH).toBe(join(root, 'fvm-cache'));
	});

	test.skipIf(process.platform !== 'win32')('reuses the Windows user JAVA_HOME even when it is absent from the process PATH', async () => {
		const home = join(root, 'host-jdk');
		const binary = jdk(home);
		responses.set('powershell.exe', { code: 0, stdout: JSON.stringify({ paths: [binary] }), stderr: '' });
		responses.set(binary, javaVersion);
		expect(await resolveJavaToolchain()).toMatchObject({ path: binary, home: realpathSync(home) });
		expect((await getToolStatus('mobile-java')).source).toBe(binary);
	});
});

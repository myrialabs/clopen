import { describe, expect, test } from 'bun:test';
import { parseAndroidAvdProfile, parseAndroidDevices, parseAvds, parseEmulatorAvdName, parseToolVersion } from './service';
import { parseAndroidSystemImagePackage } from './system-images';
import { parseFvmReleases, parseFvmVersions } from './fvm';
import { parseFlutterPubspec, parseMakefileTargets } from './project';
import { buildPosixEnvironmentLines, parsePosixProfile, selectEnvironmentPathEntries } from './environment';
import { buildFlutterRunCommand, parseFlutterRunArguments, resolveFlutterToolScope } from './flutter-run';
import { hasAndroidAvdSelection } from '$shared/types/mobile-dev';
import { matchesFlutterVersionConstraint, recommendFlutterVersions } from '$shared/utils/flutter-version-constraint';

describe('mobile development probes', () => {
	test('allows only toolchain checks to run without a project or folder', () => {
		expect(resolveFlutterToolScope('doctor', {})).toBe('toolchain');
		expect(resolveFlutterToolScope('licenses', {})).toBe('toolchain');
		expect(resolveFlutterToolScope('clean', { projectId: 'project' })).toBe('project');
		expect(resolveFlutterToolScope('pub-get', { path: '/project' })).toBe('folder');
		for (const action of ['clean', 'pub-get', 'analyze'] as const) {
			expect(() => resolveFlutterToolScope(action, {})).toThrow('Select a project or folder');
		}
		expect(() => resolveFlutterToolScope('doctor', { projectId: 'project', path: '/project' })).toThrow('Select one project or folder');
	});

	test('parses AVD names and ignores empty lines', () => {
		expect(parseAvds('\r\nPixel_8_API_35\r\nSmall phone\n')).toEqual(['Pixel_8_API_35', 'Small phone']);
	});

	test('reads AVD hardware profile and Android API from config', () => {
		const profile = parseAndroidAvdProfile('Pixel_10_Pro_XL', [
			'hw.device.name=pixel_10_pro_xl',
			'image.sysdir.1=system-images/android-37.0/google_apis_playstore_ps16k/arm64-v8a/'
		].join('\n'));
		expect(profile).toEqual({ name: 'Pixel_10_Pro_XL', deviceId: 'pixel_10_pro_xl', apiLevel: 37 });
		expect(hasAndroidAvdSelection([profile], { deviceId: 'pixel_10_pro_xl', apiLevel: 37 })).toBe(true);
		expect(hasAndroidAvdSelection([profile], { deviceId: 'pixel_10_pro_xl', apiLevel: 36 })).toBe(false);
	});

	test('parses connected Android devices without losing status or model', () => {
		expect(parseAndroidDevices('List of devices attached\nemulator-5554 device product:sdk model:Pixel_8\nR58M offline')).toEqual([
			{ serial: 'emulator-5554', status: 'device', model: 'Pixel_8', emulator: true },
			{ serial: 'R58M', status: 'offline', model: null, emulator: false }
		]);
	});

	test('reads the selected AVD name from the Android Emulator console response', () => {
		expect(parseEmulatorAvdName('Pixel_8_API_35\r\nOK\r\n')).toBe('Pixel_8_API_35');
		expect(parseEmulatorAvdName('OK\n')).toBeNull();
	});

	test('chooses newest Android system image extension and full archive size for host ABI', () => {
		const xml = '<sdk-sys-img>' +
			'<remotePackage path="system-images;android-37.0;google_apis;arm64-v8a"><api-level>37.0</api-level><extension-level>22</extension-level><archives><archive><complete><size>2104098168</size></complete></archive></archives></remotePackage>' +
			'<remotePackage path="system-images;android-37.2;google_apis;x86_64"><api-level>37.2</api-level><extension-level>24</extension-level><archives><archive><complete><size>2509408975</size></complete></archive></archives></remotePackage>' +
			'<remotePackage path="system-images;android-37.2;google_apis;arm64-v8a"><api-level>37.2</api-level><extension-level>24</extension-level><archives><archive><complete><size>2365014591</size></complete></archive></archives></remotePackage>' +
			'</sdk-sys-img>';
		expect(parseAndroidSystemImagePackage(xml, 37, 'arm64-v8a')).toEqual({
			packagePath: 'system-images;android-37.2;google_apis;arm64-v8a',
			downloadSizeBytes: 2_365_014_591
		});
		expect(parseAndroidSystemImagePackage(xml, 36, 'arm64-v8a')).toBeNull();
	});

	test('quotes shell environment paths with spaces and apostrophes', () => {
		expect(buildPosixEnvironmentLines({
			javaHome: '/opt/JDK 17',
			androidHome: '/opt/Android SDK',
			pathEntries: ['/opt/mobile/bin', "/opt/O'Neil/bin"]
		})).toEqual([
			"export JAVA_HOME='/opt/JDK 17'",
			"export ANDROID_HOME='/opt/Android SDK'",
			"export PATH='/opt/mobile/bin':'/opt/O'\\''Neil/bin':\"$PATH\""
		]);
	});

	test('expands Android and Java variables in POSIX PATH entries', () => {
		const profile = [
			'ANDROID_SDK_ROOT=$HOME/Library/Android/sdk',
			'export PATH=$PATH:$ANDROID_SDK_ROOT/emulator',
			'export PATH=$PATH:$ANDROID_SDK_ROOT/platform-tools',
			'export PATH=$PATH:$ANDROID_SDK_ROOT/cmdline-tools/latest/bin',
			'export JAVA_HOME="/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home"',
			'export PATH="$JAVA_HOME/bin:$PATH"'
		].join('\n');
		const parsed = parsePosixProfile(profile, { PATH: '/usr/bin' }, '/Users/rust142');

		expect(parsed.pathEntries).toContain('/Users/rust142/Library/Android/sdk/cmdline-tools/latest/bin');
		expect(parsed.pathEntries).toContain('/Users/rust142/Library/Android/sdk/platform-tools');
		expect(parsed.pathEntries).toContain('/Users/rust142/Library/Android/sdk/emulator');
		expect(parsed.pathEntries).toContain('/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home/bin');
		expect(parsed.javaHome).toBe('/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home');
		expect(parsed.androidHome).toBeNull();

		const exportedAndroidSdk = parsePosixProfile(profile.replace('ANDROID_SDK_ROOT=', 'export ANDROID_SDK_ROOT='), { PATH: '/usr/bin' }, '/Users/rust142');
		expect(exportedAndroidSdk.androidHome).toBe('/Users/rust142/Library/Android/sdk');
	});

	test('keeps FVM, standalone Flutter, and Android PATH entries separate', () => {
		const paths = { fvm: ['/home/user/fvm/bin'], flutter: ['/opt/flutter/bin'], android: ['/opt/android/platform-tools'] };
		expect(selectEnvironmentPathEntries('fvm', paths)).toEqual(paths.fvm);
		expect(selectEnvironmentPathEntries('flutter', paths)).toEqual(paths.flutter);
		expect(selectEnvironmentPathEntries('android', paths)).toEqual(paths.android);
	});

	test('builds safe interactive Flutter commands for POSIX and PowerShell shells', () => {
		expect(buildFlutterRunCommand('/opt/flutter sdk/bin/fvm', ['flutter', 'run', '-d', 'emulator-5554'], false)).toBe(
			"exec '/opt/flutter sdk/bin/fvm' 'flutter' 'run' '-d' 'emulator-5554'"
		);
		expect(buildFlutterRunCommand("C:\\SDK user's\\fvm.exe", ['flutter', 'run', '-d', 'emulator-5554'], true)).toBe(
			"& 'C:\\SDK user''s\\fvm.exe' 'flutter' 'run' '-d' 'emulator-5554'; $code = $LASTEXITCODE; exit $code"
		);
		expect(buildFlutterRunCommand('/usr/bin/make', ['run'], false)).toBe(
			"exec '/usr/bin/make' 'run'"
		);
	});

	test('parses editable Flutter run arguments without letting them replace the selected device', () => {
		expect(parseFlutterRunArguments('--flavor staging --dart-define="API_URL=https://example.test/v1"')).toEqual([
			'--flavor', 'staging', '--dart-define=API_URL=https://example.test/v1'
		]);
		expect(() => parseFlutterRunArguments('-d emulator-5554')).toThrow('Choose the target device from the AVD selector.');
		expect(() => parseFlutterRunArguments('--dart-define="missing-close')).toThrow('Close the quote in Run arguments.');
	});

	test('extracts tool versions from command output', () => {
		expect(parseToolVersion('Android Debug Bridge version 1.0.41\nVersion 35.0.2-12147458', /^Version\s+([^\s]+)/im)).toBe('35.0.2-12147458');
	});

	test('parses FVM cached SDKs for active-version controls', () => {
		expect(parseFvmVersions(JSON.stringify({ versions: [{ name: '3.50.0', directory: '/fvm/versions/3.50.0', flutterSdkVersion: '3.50.0', dartSdkVersion: '3.14.3', isSetup: true }] }))).toEqual([
			{ name: '3.50.0', directory: '/fvm/versions/3.50.0', flutterVersion: '3.50.0', dartVersion: '3.14.3', isSetup: true }
		]);
	});

	test('parses FVM releases for searchable version selection', () => {
		expect(parseFvmReleases(JSON.stringify({ versions: [
			{ version: '3.50.3', channel: 'stable', release_date: '2026-12-10T00:00:00Z' },
			{ version: '3.50.3', channel: 'stable', release_date: '2026-12-10T00:00:00Z' },
			{ version: '3.51.0-0.1.pre', channel: 'beta', release_date: '2026-12-12T00:00:00Z' }
		] }))).toEqual([
			{ version: '3.50.3', channel: 'stable', releaseDate: '2026-12-10T00:00:00Z' },
			{ version: '3.51.0-0.1.pre', channel: 'beta', releaseDate: '2026-12-12T00:00:00Z' }
		]);
	});

	test('reads Flutter and Dart constraints from a Flutter pubspec', () => {
		expect(parseFlutterPubspec([
			'name: sample_app',
			'environment:',
			'  sdk: ">=3.4.0 <4.0.0"',
			'  flutter: ^3.22.0',
			'flutter:',
			'  uses-material-design: true'
		].join('\n'))).toEqual({
			isFlutterProject: true,
			flutterConstraint: '^3.22.0',
			dartConstraint: '>=3.4.0 <4.0.0'
		});
	});

	test('detects Flutter SDK dependencies in packages without a root Flutter section', () => {
		expect(parseFlutterPubspec([
			'name: sample_package',
			'dependencies:',
			'  flutter:',
			'    sdk: flutter'
		].join('\n'))).toEqual({
			isFlutterProject: true,
			flutterConstraint: null,
			dartConstraint: null
		});
	});

	test('lists static Makefile targets and ignores assignments, recipes, and pattern rules', () => {
		const makefile = [
			'APP_NAME := sample',
			'.PHONY: run android-build',
			'run: deps',
			'android-build package: run',
			'run: other-dep',
			'%.o: %.c',
			'\techo recipe-target: ignored'
		].join('\n');
		expect(parseMakefileTargets(makefile)).toEqual(['run', 'android-build', 'package']);
	});

	test('matches common Dart version ranges and recommends newest compatible stable releases', () => {
		expect(matchesFlutterVersionConstraint('3.29.2', '^3.22.0')).toBe(true);
		expect(matchesFlutterVersionConstraint('4.0.0', '^3.22.0')).toBe(false);
		expect(matchesFlutterVersionConstraint('3.29.2', '>=3.20.0 <4.0.0')).toBe(true);
		expect(matchesFlutterVersionConstraint('3.29.2', 'latest')).toBeNull();
		expect(recommendFlutterVersions([
			{ version: '3.29.2', channel: 'stable' },
			{ version: '3.22.4', channel: 'stable' },
			{ version: '4.0.0', channel: 'stable' },
			{ version: '3.30.0-0.1.pre', channel: 'beta' }
		], '^3.22.0')).toEqual([
			{ version: '3.29.2', channel: 'stable' },
			{ version: '3.22.4', channel: 'stable' }
		]);
	});
});

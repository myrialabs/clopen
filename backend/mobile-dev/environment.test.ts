import { describe, expect, test } from 'bun:test';
import { buildPosixEnvironmentLines, parsePosixProfile } from './environment';

describe('Mobile Dev profile configuration', () => {
	test('reads its own generated PATH including spaces, quotes and literal variables', () => {
		const targets = {
			pathEntries: ['/opt/mobile/bin', "/opt/O'Neil/bin", '/opt/SDK tools/$literal'],
			javaHome: '/opt/JDK 17',
			androidHome: '/opt/Android SDK'
		};
		const profile = buildPosixEnvironmentLines(targets).join('\n');
		const parsed = parsePosixProfile(profile, { PATH: '/usr/bin' }, '/home/test');
		expect(parsed.pathEntries).toEqual([...targets.pathEntries, '/usr/bin']);
		expect(parsed.javaHome).toBe(targets.javaHome);
		expect(parsed.androidHome).toBe(targets.androidHome);
	});

	test('uses the final PATH assignment rather than directories removed later', () => {
		const parsed = parsePosixProfile('export PATH="/obsolete:$PATH"\nexport PATH="/current:/usr/bin"', {});
		expect(parsed.pathEntries).toEqual(['/current', '/usr/bin']);
	});

	test('distinguishes quoted hash characters, escaped spaces and shell comments', () => {
		const profile = 'export PATH="/opt/SDK #1/bin":/opt/SDK\\ tools/bin:$PATH # mobile tools';
		expect(parsePosixProfile(profile, { PATH: '/usr/bin' }).pathEntries).toEqual([
			'/opt/SDK #1/bin',
			'/opt/SDK tools/bin',
			'/usr/bin'
		]);
	});

	test('does not evaluate shell commands or accept an unterminated quoted assignment', () => {
		const parsed = parsePosixProfile(
			"export JAVA_HOME=\"unterminated\nexport ANDROID_HOME='$(touch /tmp/not-executed)'",
			{}
		);
		expect(parsed.javaHome).toBeNull();
		expect(parsed.androidHome).toBe('$(touch /tmp/not-executed)');
	});
});

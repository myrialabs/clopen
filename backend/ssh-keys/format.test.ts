import { describe, expect, test } from 'bun:test';
import { keyIdentity, keyTypeLabel, md5Fingerprint, parsePublicKeyLine, rsaBits, sha256Fingerprint, slugify } from './format';

// Expected values are what `ssh-keygen -l` (and `-E md5`) print for these keys.
const ED25519 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBqer68ZmSgEtpAvxLWcM/vvQ/CNWjPM/Gd7aU4ingV0 test (clopen)';
const RSA = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQD0xcR5sltPN338Sv0w7xJS4JysKKlurtbZsSorMf7MMK4ju34D+rB9XrXEmFZ0d7K6xlBrd8nCyFkV2Idu+0d7Y9YnFGcGa/W0kWDx2D0MpDdyyAp14y9P/XnWvG2SLJjP1WN7pvSm0iSbVsASxYO3UbLOOtPKvxb2bXYpHW9/AyT/wcrPwWKJMHT+x5719ODILPGIpiho24rvRrii6c20ZrMBi7aRwaNHUzQCaSr/SSM+UAWc1httG4Bw5FG0DTQaymYTpG3LCZHgoFuoeriTDvYclL9Rbimmt4T0TMeucgSb/7JJ7YWjd0gg8eIJpF9Xj7lY5hlM22FF9aseWgMxhiyNX3QuH2OVIZt5S8kuGccEIE35gB1qZC8R0joK3zJqqhG4OLZXn2DaqAiw6rkibUqIMHPaS5itIo2YeCntE0r5HoYBLkxT6+NbNk8RKBe98O7IQVskgjAzsdfyTqHh0/h+CVJju+zaWTpb37dIFFkorArDqM2Nwx8p1efdVfM=';

describe('ssh public key format', () => {
	test('parses type, blob and a comment with spaces', () => {
		const parsed = parsePublicKeyLine(ED25519);
		expect(parsed?.type).toBe('ssh-ed25519');
		expect(parsed?.comment).toBe('test (clopen)');
	});

	test('rejects a private key, a mangled blob and a type that does not match its blob', () => {
		expect(parsePublicKeyLine('-----BEGIN OPENSSH PRIVATE KEY-----')).toBeNull();
		expect(parsePublicKeyLine('ssh-ed25519 not*base64')).toBeNull();
		expect(parsePublicKeyLine(ED25519.replace('ssh-ed25519', 'ssh-rsa'))).toBeNull();
	});

	test('fingerprints match ssh-keygen', () => {
		const ed = parsePublicKeyLine(ED25519)!;
		expect(sha256Fingerprint(ed.blob)).toBe('SHA256:/EHWk4nvwDe7SQjDnPOhJmc1AsP/npR35xUv0UhxDG8');
		expect(md5Fingerprint(ed.blob)).toBe('9d:d0:71:3f:41:5a:bc:a1:88:b4:77:13:b7:9c:d2:40');
		const rsa = parsePublicKeyLine(RSA)!;
		expect(sha256Fingerprint(rsa.blob)).toBe('SHA256:VUGi71AFUnZ9ABr1ommJqWjEbLGFMPiRSoO0G5daYaM');
		expect(md5Fingerprint(rsa.blob)).toBe('78:e3:07:55:78:78:f7:cc:28:b6:07:66:6e:3e:6a:43');
	});

	test('reads the RSA size and labels key types', () => {
		const rsa = parsePublicKeyLine(RSA)!;
		expect(rsaBits(rsa.blob)).toBe(3072);
		expect(keyTypeLabel('ssh-rsa', rsa.blob)).toBe('RSA 3072');
		expect(keyTypeLabel('ssh-ed25519')).toBe('ED25519');
		expect(keyTypeLabel('ecdsa-sha2-nistp256')).toBe('ECDSA P-256');
	});

	test('compares keys without their comment', () => {
		expect(keyIdentity(ED25519)).toBe(keyIdentity(ED25519.replace('test (clopen)', 'other')));
	});

	test('slugify makes a safe file name part', () => {
		expect(slugify('My GitHub / Work!')).toBe('my_github_work');
		expect(slugify('***')).toBe('key');
	});
});

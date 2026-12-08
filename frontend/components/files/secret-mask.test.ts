/**
 * What the editor covers: every value of a file named for its secrets, and
 * the body of a private key in any file — nothing found by guessing.
 */

import { describe, it, expect } from 'bun:test';
import { findSecretRanges, hasPrivateKey, isSecretFile, maskSecretText } from './secret-mask';

const covered = (fileName: string, content: string) => {
	const lines = content.split('\n');
	return findSecretRanges(fileName, content).map((range) => lines[range.line - 1].slice(range.startColumn - 1, range.endColumn - 1));
};

describe('isSecretFile', () => {
	it('covers dotenv files only', () => {
		for (const name of ['.env', '.env.production.local', '/repo/.dev.vars', 'prod.env']) {
			expect(isSecretFile(name)).toBe(true);
		}
		for (const name of ['config.ts', '.env.json', '.npmrc', '.pypirc', '.netrc', 'credentials', 'prod.tfvars']) {
			expect(isSecretFile(name)).toBe(false);
		}
	});
});

describe('findSecretRanges', () => {
	it('covers plain, exported and commented-out values', () => {
		expect(covered('.env', 'DB=clopen_dev\nexport TOKEN=abc\n# OLD=secret\n# Database settings\nEMPTY=')).toEqual([
			'clopen_dev',
			'abc',
			'secret'
		]);
	});

	it('leaves settings files that can hold a token alone', () => {
		expect(findSecretRanges('.npmrc', '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\nregistry=https://x')).toEqual([]);
	});

	it('covers a private key body in any file, leaving its markers', () => {
		const pem = 'const key = `\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nAAAB\n-----END RSA PRIVATE KEY-----`;\nconst x = 1;';
		expect(covered('config.ts', pem)).toEqual(['MIIEow', 'AAAB']);
		const ids = new Set(findSecretRanges('config.ts', pem).map((range) => range.id));
		expect(ids.size).toBe(1);
		expect(hasPrivateKey(pem)).toBe(true);
	});

	it('leaves ordinary code alone', () => {
		expect(findSecretRanges('config.ts', 'const password = "x";\nconst token = process.env.TOKEN;')).toEqual([]);
		expect(hasPrivateKey('// mentions PRIVATE KEY in a comment')).toBe(false);
	});
});

describe('maskSecretText', () => {
	it('replaces covered stretches for text shown outside the editor', () => {
		expect(maskSecretText('.env', 'A=secret\nB=')).toBe('A=••••••\nB=');
	});

	it('covers bare key-body lines when the file is known to hold a key', () => {
		const body = 'MIIEowIBAAKCAQEAx1234';
		expect(maskSecretText('id_rsa', body)).toBe(body);
		expect(maskSecretText('id_rsa', body, true)).toBe('•'.repeat(body.length));
	});
});

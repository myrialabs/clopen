import { describe, expect, test, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectInstallMethod, installGlobalDir } from './install-method';

const dir = mkdtempSync(join(tmpdir(), 'clopen-install-'));
const saved = process.env.CLOPEN_INSTALL_METHOD;
afterEach(() => {
	if (saved === undefined) delete process.env.CLOPEN_INSTALL_METHOD;
	else process.env.CLOPEN_INSTALL_METHOD = saved;
});

describe('install method', () => {
	test('a package under node_modules is a global install, and updates where it lives', () => {
		const root = join(dir, 'srv', 'bun', 'install', 'global', 'node_modules', '@myrialabs', 'clopen');
		mkdirSync(root, { recursive: true });
		expect(detectInstallMethod(root)).toBe('global');
		expect(installGlobalDir(root)).toBe(join(dir, 'srv', 'bun', 'install', 'global'));
	});

	test('a checkout is source', () => {
		const root = join(dir, 'checkout');
		mkdirSync(join(root, '.git'), { recursive: true });
		expect(detectInstallMethod(root)).toBe('source');
		const loose = join(dir, 'loose');
		mkdirSync(loose, { recursive: true });
		expect(detectInstallMethod(loose)).toBe('source');
	});

	test('the desktop app says it manages the files', () => {
		process.env.CLOPEN_INSTALL_METHOD = 'managed';
		expect(detectInstallMethod(join(dir, 'anything'))).toBe('managed');
	});
});

process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { computeLauncherFingerprint, launcherClosure, launcherPackageImports } from './launcher-fingerprint';

// Shaped like a global install, whose own path runs through a node_modules folder.
const base = mkdtempSync(join(tmpdir(), 'clopen-launcher-'));
const root = join(base, 'node_modules', '@myrialabs', 'clopen');
mkdirSync(root, { recursive: true });
afterAll(() => rmSync(base, { recursive: true, force: true }));

function put(file: string, content: string) {
	mkdirSync(dirname(join(root, file)), { recursive: true });
	writeFileSync(join(root, file), content);
}

put('bin/clopen.ts', [
	'#!/usr/bin/env bun',
	"import { join } from 'path';",
	"import { supervise } from '../shared/supervisor';",
	"import dep from 'some-dependency';",
	'async function helper() {',
	"  const { run } = await import('../backend/helper');",
	'  return run;',
	'}',
	'supervise(join, dep, helper);'
].join('\n'));
put('shared/supervisor.ts', "import { tree } from './tree';\nexport const supervise = tree;");
put('shared/tree.ts', 'export const tree = () => {};');
put('backend/helper.ts', 'export const run = () => {};');
put('node_modules/some-dependency/index.js', 'module.exports = 1;');
put('node_modules/some-dependency/package.json', '{"name":"some-dependency","main":"index.js"}');

describe('launcherClosure', () => {
	test('follows static project imports only, even inside an installed package', () => {
		expect(launcherClosure(root)).toEqual(['bin/clopen.ts', 'shared/supervisor.ts', 'shared/tree.ts']);
	});

	test('reports the packages it imports, which the fingerprint cannot see', () => {
		expect(launcherPackageImports(root)).toEqual(['some-dependency']);
	});

	test('in this repository the launcher imports no packages', () => {
		expect(launcherPackageImports(join(import.meta.dir, '../..'))).toEqual([]);
	});

	test('in this repository it is the launcher shim and its protocol, nothing more', () => {
		// Every file here costs every user a manual restart when a release
		// changes it. The commands (bin/cli.ts), the core (bin/serve.ts) and the
		// supervisor are loaded fresh on each restart and must stay out — adding
		// a static import to the launcher should be a decision, made here.
		expect(launcherClosure(join(import.meta.dir, '../..'))).toEqual([
			'bin/clopen.ts',
			'shared/utils/launcher-protocol.ts',
			'shared/utils/launcher-shim.ts'
		]);
	});
});

describe('computeLauncherFingerprint', () => {
	test('changes when a file the launcher loads changes, and not otherwise', () => {
		const before = computeLauncherFingerprint(root);
		expect(computeLauncherFingerprint(root)).toBe(before);

		put('backend/helper.ts', 'export const run = () => 2;');
		expect(computeLauncherFingerprint(root)).toBe(before);

		put('shared/tree.ts', 'export const tree = () => 1;');
		expect(computeLauncherFingerprint(root)).not.toBe(before);
	});
});

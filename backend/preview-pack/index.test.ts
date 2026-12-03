import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tarGz } from '@myrialabs/zipkit';
import { createPreviewPack, packPath, type PreviewPackStatus } from './index';

const encode = (text: string) => new TextEncoder().encode(text);

let dir: string;
let distDir: string;
let root: string;
let tarball: string;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), 'clopen-preview-pack-'));
	distDir = join(dir, 'dist');
	root = join(dir, 'stack');
	mkdirSync(distDir, { recursive: true });
	writeFileSync(join(distDir, 'preview-pack.json'), JSON.stringify({ version: '9.9.9' }));
	tarball = join(dir, 'pack.tgz');
	writeFileSync(
		tarball,
		await tarGz([
			{ name: 'package/package.json', data: encode('{"name":"pack"}') },
			{ name: 'package/files/assets/dicom-abc123.js', data: encode('export default 1;') },
			{ name: 'package/files/vendor/file-viewer/wasm/typst/fonts/a.otf', data: encode('font') },
			{ name: 'package/files/../escape.js', data: encode('nope') }
		])
	);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('preview pack', () => {
	test('a build that never split the pack off has nothing to install', async () => {
		rmSync(join(distDir, 'preview-pack.json'));
		const pack = createPreviewPack({ distDir, root, development: false, localTarball: tarball });
		expect(pack.status().state).toBe('bundled');
		expect((await pack.install()).state).toBe('bundled');
		expect(existsSync(root)).toBe(false);
	});

	test('installs, reports progress, serves its files and nothing else', async () => {
		const seen: PreviewPackStatus['state'][] = [];
		const pack = createPreviewPack({
			distDir,
			root,
			development: false,
			localTarball: tarball,
			onStatus: (status) => seen.push(status.state)
		});
		expect(pack.status()).toMatchObject({ state: 'missing', version: '9.9.9' });
		expect(pack.resolveFile('/assets/dicom-abc123.js')).toBeNull();

		const done = await pack.install();
		expect(done.state).toBe('installed');
		expect(seen).toEqual(['installing', 'installed']);

		const served = pack.resolveFile('/assets/dicom-abc123.js');
		expect(served && readFileSync(served, 'utf8')).toBe('export default 1;');
		expect(pack.resolveFile('/vendor/file-viewer/wasm/typst/fonts/a.otf')).not.toBeNull();
		expect(pack.resolveFile('/assets/../../escape.js')).toBeNull();
		expect(pack.resolveFile('/index.html')).toBeNull();
		expect(pack.resolveFile('/assets/missing.js')).toBeNull();
		expect(existsSync(join(root, 'escape.js'))).toBe(false);
		expect(existsSync(join(root, '9.9.9.partial'))).toBe(false);
	});

	test('says where it is installed and can be removed again', async () => {
		const pack = createPreviewPack({ distDir, root, development: false, localTarball: tarball });
		expect(pack.status().location).toBeNull();
		await pack.install();
		expect(pack.status().location).toBe(join(root, '9.9.9'));
		const removed = await pack.remove();
		expect(removed).toMatchObject({ state: 'missing', location: null });
		expect(existsSync(root)).toBe(false);
		expect(pack.resolveFile('/assets/dicom-abc123.js')).toBeNull();
	});

	test('removes other versions once a new one is in', async () => {
		mkdirSync(join(root, '1.0.0'), { recursive: true });
		const pack = createPreviewPack({ distDir, root, development: false, localTarball: tarball });
		await pack.install();
		expect(existsSync(join(root, '1.0.0'))).toBe(false);
		expect(existsSync(join(root, '9.9.9'))).toBe(true);
	});

	test('a failed install says why and keeps nothing half-written', async () => {
		writeFileSync(tarball, 'not a tarball');
		const pack = createPreviewPack({ distDir, root, development: false, localTarball: tarball });
		const result = await pack.install();
		expect(result.state).toBe('failed');
		expect(result.error).toBeTruthy();
		expect(existsSync(join(root, '9.9.9'))).toBe(false);
		expect(existsSync(join(root, '9.9.9.partial'))).toBe(false);
	});
});

describe('packPath', () => {
	test('keeps paths under files/ and refuses anything that leaves it', () => {
		expect(packPath('package/files/assets/a.js')).toBe('assets/a.js');
		expect(packPath('package/package.json')).toBeNull();
		expect(packPath('package/files/../../etc/passwd')).toBeNull();
		expect(packPath('package/files/')).toBeNull();
	});
});

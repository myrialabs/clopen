#!/usr/bin/env bun
/**
 * Move the preview pack out of dist/ into preview-pack/, a package of its
 * own (shared/constants/preview-pack.ts).
 *
 * Runs after `vite build`. Moves the chunks scripts/vite-preview-pack.ts
 * recorded, the File Viewer runtime assets of the pack's renderers and the
 * vendor directories it lists — each with its brotli copy — keeping their
 * paths, so once installed they are served at the URLs the bundle already
 * uses. Writes:
 *
 *   preview-pack/package.json   `@myrialabs/clopen-preview-pack` at Clopen's version
 *   preview-pack/files/…        the moved files, under their dist/ paths
 *   dist/preview-pack.json      what moved, so the server knows the pack is split off
 */

import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DEFAULT_RENDERER_DEFINITIONS } from '@file-viewer/core/headless';
import { PREVIEW_PACK_PACKAGE, PREVIEW_PACK_PACKAGES, PREVIEW_PACK_VENDOR_DIRECTORIES } from '../shared/constants/preview-pack';
import { PREVIEW_PACK_GRAPH_FILE } from './vite-preview-pack';

const root = resolve(import.meta.dir, '..');
const dist = join(root, 'dist');
const packRoot = join(root, 'preview-pack');
const packFiles = join(packRoot, 'files');

/** Runtime assets of a bundled renderer that only matter for the pack's formats. */
const PACK_ONLY_ASSET_IDS = new Set(['pdf-cjk-font-fallback']);

function relativeToDist(path: string): string {
	return relative(dist, path).split('\\').join('/');
}

/** A path plus the compressed copies precompress wrote beside it. */
function withCompressedCopies(path: string): string[] {
	return [path, `${path}.br`, `${path}.gz`].filter((candidate) => existsSync(join(dist, candidate)));
}

function move(path: string) {
	const from = join(dist, path);
	const to = join(packFiles, path);
	mkdirSync(dirname(to), { recursive: true });
	try {
		renameSync(from, to);
	} catch {
		cpSync(from, to, { recursive: true });
		rmSync(from, { recursive: true, force: true });
	}
}

function bytes(path: string): number {
	const stats = statSync(path);
	if (!stats.isDirectory()) return stats.size;
	let total = 0;
	for (const entry of new Bun.Glob('**/*').scanSync({ cwd: path, onlyFiles: true })) total += statSync(join(path, entry)).size;
	return total;
}

const graphPath = join(dist, PREVIEW_PACK_GRAPH_FILE);
if (!existsSync(graphPath)) {
	console.error(`[preview-pack] ${relativeToDist(graphPath)} is missing; run vite build first.`);
	process.exit(1);
}

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
const chunkFiles = (JSON.parse(readFileSync(graphPath, 'utf8')) as { files: string[] }).files;

// File Viewer's runtime assets, by the renderer that needs them.
const packPackages = new Set<string>(PREVIEW_PACK_PACKAGES);
const packRendererIds = new Set(
	DEFAULT_RENDERER_DEFINITIONS.filter((definition) => packPackages.has(definition.packageName ?? '')).map((definition) => definition.id)
);
const assetManifestPath = join(dist, 'vendor/file-viewer/flyfish-viewer-assets.json');
const runtimeAssets = existsSync(assetManifestPath)
	? (JSON.parse(readFileSync(assetManifestPath, 'utf8')) as { assets: { id: string; rendererId: string; to: string; copied: boolean }[] }).assets
	: [];
const bundledAssetPaths = new Set(
	runtimeAssets
		.filter((asset) => asset.copied && !packRendererIds.has(asset.rendererId) && !PACK_ONLY_ASSET_IDS.has(asset.id))
		.map((asset) => relativeToDist(asset.to))
);
const vendorFiles = [
	...new Set(
		runtimeAssets
			.filter((asset) => asset.copied && (packRendererIds.has(asset.rendererId) || PACK_ONLY_ASSET_IDS.has(asset.id)))
			.map((asset) => relativeToDist(asset.to))
			.filter((path) => !bundledAssetPaths.has(path) && existsSync(join(dist, path)))
	)
];

rmSync(packRoot, { recursive: true, force: true });
mkdirSync(packFiles, { recursive: true });

/** Drop paths inside a directory that moves as a whole. */
function outermost(paths: string[]): string[] {
	const sorted = [...new Set(paths)].sort();
	return sorted.filter((path) => !sorted.some((other) => other !== path && path.startsWith(`${other}/`)));
}

const extraVendorFiles = PREVIEW_PACK_VENDOR_DIRECTORIES.filter((path) => existsSync(join(dist, path)));
const moved = outermost([...chunkFiles, ...vendorFiles, ...extraVendorFiles]).flatMap(withCompressedCopies);
let movedBytes = 0;
for (const path of moved) {
	movedBytes += bytes(join(dist, path));
	move(path);
}

// Every browser Clopen supports takes brotli, which the server sends first;
// the gzip copies would only make the npm package bigger. A file that is a
// .gz in its own right (no original beside it) stays.
for (const copy of new Bun.Glob('**/*.gz').scanSync({ cwd: packFiles, onlyFiles: true })) {
	if (existsSync(join(packFiles, copy.slice(0, -'.gz'.length)))) rmSync(join(packFiles, copy));
}

writeFileSync(
	join(packRoot, 'package.json'),
	`${JSON.stringify(
		{
			name: PREVIEW_PACK_PACKAGE,
			version,
			description: "Clopen's on-demand file previews: the File Viewer renderers for less common formats.",
			license: 'MIT',
			repository: { type: 'git', url: 'git+https://github.com/myrialabs/clopen.git' },
			files: ['files']
		},
		null,
		'\t'
	)}\n`
);
writeFileSync(join(dist, 'preview-pack.json'), `${JSON.stringify({ package: PREVIEW_PACK_PACKAGE, version, files: moved.length }, null, '\t')}\n`);
rmSync(graphPath, { force: true });

console.log(
	`[preview-pack] moved ${moved.length} files (${(movedBytes / 1024 / 1024).toFixed(1)} MB) to ${relative(root, packRoot)}; dist/ is now ${(bytes(dist) / 1024 / 1024).toFixed(1)} MB`
);

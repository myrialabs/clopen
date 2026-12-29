/**
 * The preview pack on this server: whether it is here, getting it, serving it.
 *
 * The pack (shared/constants/preview-pack.ts) is File Viewer's less common
 * renderers, split out of `dist/` at build time and published as its own npm
 * package at Clopen's version. It is installed from Settings → Agents → Install —
 * where a preview that needs it sends you — into
 * `<data dir>/stack/preview-pack/<version>/`, and its files are served at
 * the URLs the bundle gave them, so the bundle loads them like its own.
 *
 * The download is checked against the registry's sha512 before anything is
 * written, unpacked into a staging directory and only then renamed into
 * place, and other versions are removed once the new one is in. A build that
 * never split the pack off — development, or a build run without the split
 * script — reports it as bundled and there is nothing to install.
 *
 * `CLOPEN_PREVIEW_PACK_TARBALL` points the install at a local `.tgz` instead
 * of the registry, for an offline machine or for testing a build before it
 * is published.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { extractStream } from '@myrialabs/zipkit';
import { debug } from '$shared/utils/logger';
import { PREVIEW_PACK_PACKAGE, PREVIEW_PACK_PATH_PREFIXES } from '$shared/constants/preview-pack';
import { SERVER_ENV } from '$backend/utils/env';
import { getClopenDir } from '$backend/utils/paths';
import { ws } from '$backend/utils/ws';

export type PreviewPackState = 'bundled' | 'missing' | 'installing' | 'installed' | 'failed';

export interface PreviewPackStatus {
	state: PreviewPackState;
	version: string;
	receivedBytes: number;
	/** Size of the download, once the registry has said. */
	totalBytes: number | null;
	error: string | null;
	/** Where the installed pack is on the server. */
	location: string | null;
}

const INSTALLED_MARKER = '.installed';

const CLOPEN_VERSION = (() => {
	try {
		return (JSON.parse(readFileSync(resolve(import.meta.dir, '../../package.json'), 'utf8')) as { version: string }).version;
	} catch {
		return '0.0.0';
	}
})();

/** The registry document for a version: where its tarball is and what it hashes to. */
async function registryTarball(version: string): Promise<{ url: string; integrity: string }> {
	const response = await fetch(`https://registry.npmjs.org/${PREVIEW_PACK_PACKAGE.replace('/', '%2F')}/${version}`);
	if (response.status === 404) throw new Error(`The preview pack for Clopen ${version} isn't published.`);
	if (!response.ok) throw new Error(`The registry answered ${response.status}.`);
	const manifest = (await response.json()) as { dist?: { tarball?: string; integrity?: string } };
	if (!manifest.dist?.tarball || !manifest.dist.integrity?.startsWith('sha512-')) {
		throw new Error('The registry listed the preview pack without a sha512 checksum.');
	}
	return { url: manifest.dist.tarball, integrity: manifest.dist.integrity };
}

/** A tarball entry's path inside the pack, or null for anything outside `files/` or unsafe. */
export function packPath(entryName: string): string | null {
	const inPackage = entryName.replace(/^package\//, '');
	if (!inPackage.startsWith('files/')) return null;
	const relative = normalize(inPackage.slice('files/'.length));
	if (!relative || relative === '.' || isAbsolute(relative) || relative.split(sep).includes('..')) return null;
	return relative;
}

async function extract(bytes: Uint8Array, target: string): Promise<number> {
	let written = 0;
	let current: { path: string | null; parts: Uint8Array[] } | null = null;
	for await (const { info, chunk, done } of extractStream(bytes, { format: 'tar.gz', maxTotalBytes: 2 * 1024 * 1024 * 1024 })) {
		if (info.type !== 'file') continue;
		current ??= { path: packPath(info.name), parts: [] };
		if (chunk.byteLength > 0) current.parts.push(chunk);
		if (!done) continue;
		if (current.path) {
			const destination = join(target, current.path);
			await mkdir(dirname(destination), { recursive: true });
			await writeFile(destination, Buffer.concat(current.parts));
			written++;
		}
		current = null;
	}
	return written;
}

export interface PreviewPackOptions {
	/** The built frontend; its `preview-pack.json` says the pack was split off. */
	distDir: string;
	/** Where pack versions are installed. */
	root: string;
	/** A development server serves every renderer from node_modules. */
	development: boolean;
	/** A local `.tgz` to install instead of downloading from the registry. */
	localTarball?: string;
	/** Told about every status change. */
	onStatus?: (status: PreviewPackStatus) => void;
}

export function createPreviewPack(options: PreviewPackOptions) {
	const splitMarker = join(options.distDir, 'preview-pack.json');

	/** The pack's version: the one split off this build, else Clopen's own. */
	const packVersion = (): string => {
		try {
			return (JSON.parse(readFileSync(splitMarker, 'utf8')) as { version?: string }).version ?? CLOPEN_VERSION;
		} catch {
			return CLOPEN_VERSION;
		}
	};
	const installedDir = () => join(options.root, packVersion());
	/** Whether this build carries every renderer itself. */
	const isBundled = () => options.development || !existsSync(splitMarker);
	const isInstalled = () => existsSync(join(installedDir(), INSTALLED_MARKER));

	let progress: Pick<PreviewPackStatus, 'receivedBytes' | 'totalBytes' | 'error'> = {
		receivedBytes: 0,
		totalBytes: null,
		error: null
	};
	let installing: Promise<PreviewPackStatus> | null = null;

	function status(): PreviewPackStatus {
		const state: PreviewPackState = isBundled()
			? 'bundled'
			: isInstalled()
				? 'installed'
				: installing
					? 'installing'
					: progress.error
						? 'failed'
						: 'missing';
		return { state, version: packVersion(), ...progress, location: state === 'installed' ? installedDir() : null };
	}

	/** Throttled to whole percents, so a download doesn't flood every client. */
	let lastPublishedPercent = -1;
	function publish(force = false) {
		const current = status();
		const percent = current.totalBytes ? Math.floor((current.receivedBytes / current.totalBytes) * 100) : 0;
		if (!force && percent === lastPublishedPercent) return;
		lastPublishedPercent = percent;
		options.onStatus?.(current);
	}

	async function download(url: string, integrity: string): Promise<Uint8Array> {
		const response = await fetch(url);
		if (!response.ok || !response.body) throw new Error(`Downloading the preview pack failed (${response.status}).`);
		const length = Number(response.headers.get('content-length'));
		progress = { ...progress, totalBytes: Number.isFinite(length) && length > 0 ? length : null };
		const hasher = new Bun.CryptoHasher('sha512');
		const parts: Uint8Array[] = [];
		const reader = response.body.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			hasher.update(value);
			parts.push(value);
			progress = { ...progress, receivedBytes: progress.receivedBytes + value.byteLength };
			publish();
		}
		if (`sha512-${hasher.digest('base64')}` !== integrity) {
			throw new Error('The preview pack download is corrupt (checksum mismatch).');
		}
		return Buffer.concat(parts);
	}

	async function pruneOtherVersions(keep: string): Promise<void> {
		let entries: string[];
		try {
			entries = await readdir(options.root);
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry === keep) continue;
			await rm(join(options.root, entry), { recursive: true, force: true }).catch((error) => {
				debug.warn('file', `Could not remove preview pack ${entry}`, error);
			});
		}
	}

	async function run(): Promise<PreviewPackStatus> {
		const version = packVersion();
		const target = installedDir();
		const staging = `${target}.partial`;
		try {
			let bytes: Uint8Array;
			if (options.localTarball) {
				bytes = new Uint8Array(await Bun.file(options.localTarball).arrayBuffer());
				progress = { ...progress, receivedBytes: bytes.byteLength, totalBytes: bytes.byteLength };
			} else {
				const tarball = await registryTarball(version);
				bytes = await download(tarball.url, tarball.integrity);
			}
			await rm(staging, { recursive: true, force: true });
			await mkdir(staging, { recursive: true });
			const files = await extract(bytes, staging);
			if (files === 0) throw new Error('The preview pack was empty.');
			await writeFile(join(staging, INSTALLED_MARKER), `${version}\n`);
			await rm(target, { recursive: true, force: true });
			await rename(staging, target);
			await pruneOtherVersions(version);
			debug.log('file', `Installed preview pack ${version} (${files} files)`);
		} catch (error) {
			await rm(staging, { recursive: true, force: true }).catch(() => {});
			debug.warn('file', 'Installing the preview pack failed', error);
			const message = error instanceof Error ? error.message : String(error);
			progress = { ...progress, error: message || 'The preview pack could not be installed.' };
		}
		installing = null;
		publish(true);
		return status();
	}

	return {
		status,

		/** Install the pack, or join the install already running. */
		install(): Promise<PreviewPackStatus> {
			if (isBundled() || isInstalled()) return Promise.resolve(status());
			if (!installing) {
				progress = { receivedBytes: 0, totalBytes: null, error: null };
				installing = run();
				publish(true);
			}
			return installing;
		},

		/** Remove the installed pack; previews that need it ask for it again. */
		async remove(): Promise<PreviewPackStatus> {
			if (isBundled() || installing) return status();
			await rm(options.root, { recursive: true, force: true });
			progress = { receivedBytes: 0, totalBytes: null, error: null };
			publish(true);
			debug.log('file', 'Removed the preview pack');
			return status();
		},

		/**
		 * The installed pack's file behind a URL path, if this request is for one.
		 * Only paths under the pack's prefixes are looked up, and never outside it.
		 */
		resolveFile(urlPath: string): string | null {
			const relative = urlPath.replace(/^\/+/, '');
			if (!PREVIEW_PACK_PATH_PREFIXES.some((prefix) => relative.startsWith(prefix))) return null;
			if (isBundled() || !isInstalled()) return null;
			const root = installedDir();
			const file = resolve(root, relative);
			if (!file.startsWith(`${root}${sep}`)) return null;
			try {
				return statSync(file).isFile() ? file : null;
			} catch {
				return null;
			}
		}
	};
}

const previewPack = createPreviewPack({
	distDir: resolve(process.cwd(), 'dist'),
	root: join(getClopenDir(), 'stack', 'preview-pack'),
	development: SERVER_ENV.isDevelopment,
	localTarball: process.env.CLOPEN_PREVIEW_PACK_TARBALL?.trim() || undefined,
	onStatus: (status) => ws.emit.signedIn('preview-pack:status', status)
});

export const getPreviewPackStatus = previewPack.status;
export const installPreviewPack = previewPack.install;
export const removePreviewPack = previewPack.remove;
export const resolvePreviewPackFile = previewPack.resolveFile;

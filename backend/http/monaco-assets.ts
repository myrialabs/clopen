/**
 * The code editor's own files, served from the installed `monaco-editor`.
 *
 * They used to come from a public CDN, which made that CDN's scripts trusted
 * on the page that holds the session, and left the editor blank offline. The
 * files are public and the same for everyone, so no session is asked for —
 * the loader fetches them with plain `<script>` tags, which cannot send one.
 */

import { Elysia } from 'elysia';
import { dirname, join, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { debug } from '$shared/utils/logger';

const FOLDER = (() => {
	try {
		return dirname(Bun.resolveSync('monaco-editor/package.json', import.meta.dir));
	} catch (error) {
		debug.error('server', 'The code editor is not installed:', error);
		return null;
	}
})();

/**
 * The version on disk, read again for one not seen: an update replaces the
 * files under a running server, and the new page asks for the new version
 * before the restart. The address says which, so neither gets the other's.
 */
let onDisk: string | null = null;
async function isOnDisk(version: string): Promise<boolean> {
	if (!FOLDER) return false;
	if (onDisk !== version) {
		onDisk = await Bun.file(join(FOLDER, 'package.json')).json().then((manifest: { version: string }) => manifest.version, () => null);
		compressed.clear();
	}
	return onDisk === version;
}

/** The file behind a requested path, or null when it leaves the editor's folder. */
export function monacoFile(path: string): string | null {
	if (!FOLDER) return null;
	const base = join(FOLDER, 'min', 'vs');
	let decoded: string;
	try {
		decoded = decodeURIComponent(path);
	} catch {
		return null;
	}
	const file = resolve(base, decoded);
	return file.startsWith(base + sep) && !decoded.includes('\0') ? file : null;
}

/** Compressed once each: the editor is a few files of several megabytes. */
const compressed = new Map<string, Uint8Array<ArrayBuffer>>();

export const monacoAssetsRoute = new Elysia().get('/api/monaco/:version/vs/*', async ({ params, request }) => {
	const path = (await isOnDisk(params.version)) ? monacoFile(params['*']) : null;
	const file = path ? Bun.file(path) : null;
	if (!path || !file || !(await file.exists())) return new Response('Not found', { status: 404 });
	const headers: Record<string, string> = {
		'Content-Type': file.type || 'application/octet-stream',
		'Cache-Control': 'public, max-age=31536000, immutable',
		Vary: 'Accept-Encoding'
	};
	if (!/\.(js|css)$/.test(path) || !/\bgzip\b/.test(request.headers.get('accept-encoding') ?? '')) return new Response(file, { headers });
	let body = compressed.get(path);
	if (!body) {
		body = new Uint8Array(gzipSync(await file.arrayBuffer()));
		compressed.set(path, body);
	}
	return new Response(body, { headers: { ...headers, 'Content-Encoding': 'gzip' } });
});

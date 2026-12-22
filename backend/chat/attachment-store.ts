/**
 * Attachment store — every attached file kept once, every chat with its own copy.
 *
 * A file is stored by the SHA-256 of its bytes under `<data>/attachments`, so
 * attaching the same file ten times, in ten chats or after an edit, keeps one
 * copy in Clopen's data. Stored files are never changed.
 *
 * What an engine works on is a copy in the chat's own folder,
 * `.clopen/attachments/<chat id>/` under the chat's working root. Each chat
 * gets its own: the agent in one chat may edit or delete the file it was
 * given, and the same file attached in another chat stays exactly as it was
 * attached. On filesystems that can clone (APFS, Btrfs, XFS) the copy shares
 * the stored bytes until one side changes them.
 *
 * A folder is stored as a small manifest — its name and, for each file in
 * it, the relative path and the stored file — and copied into the chat as a
 * real folder.
 *
 * `attachment_refs` records which chats use which stored file. When the last
 * chat using a file is deleted, the file is no longer referenced, and the
 * cleanup removes it once it is older than a grace period (an upload that a
 * message box has not sent yet is referenced by nothing).
 */

import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, normalize, sep } from 'node:path';
import { getClopenDir } from '$backend/utils/paths';
import { attachmentRefQueries } from '$backend/database/queries';
import { ensureDiskSpace } from '$backend/files/disk-space';
import { allocatedBytes } from '$backend/storage/fs-size';
import { debug } from '$shared/utils/logger';
import { FOLDER_MEDIA_TYPE } from '$shared/constants/attachments';

export { FOLDER_MEDIA_TYPE };

/** Where a chat's copies live, under its working root. */
export const ATTACHMENTS_DIR = join('.clopen', 'attachments');

const BLOB_ID = /^[0-9a-f]{64}$/;

export function isBlobId(value: unknown): value is string {
	return typeof value === 'string' && BLOB_ID.test(value);
}

export function attachmentStoreDir(): string {
	return join(getClopenDir(), 'attachments');
}

function tempDir(): string {
	return join(attachmentStoreDir(), 'tmp');
}

export function blobPath(blob: string): string {
	if (!isBlobId(blob)) throw new Error('Not a stored attachment id');
	return join(attachmentStoreDir(), blob.slice(0, 2), blob);
}

export function hasBlob(blob: string): boolean {
	return isBlobId(blob) && existsSync(blobPath(blob));
}

export function blobSize(blob: string): number {
	return statSync(blobPath(blob)).size;
}

/** Move a finished temp file into the store, or drop it when the same bytes are already there. */
function settle(tempPath: string, blob: string): void {
	const target = blobPath(blob);
	if (existsSync(target)) {
		unlinkSync(tempPath);
		return;
	}
	mkdirSync(dirname(target), { recursive: true });
	renameSync(tempPath, target);
	// Never changed again: a chat's own copy is what gets edited.
	chmodSync(target, 0o444);
}

/** Keep bytes already in memory; returns their id. */
export function putBlob(data: Uint8Array): { blob: string; size: number } {
	const blob = new Bun.CryptoHasher('sha256').update(data).digest('hex');
	if (existsSync(blobPath(blob))) return { blob, size: data.byteLength };
	ensureDiskSpace(attachmentStoreDir(), data.byteLength);
	mkdirSync(tempDir(), { recursive: true });
	const temp = join(tempDir(), crypto.randomUUID());
	writeFileSync(temp, data);
	settle(temp, blob);
	return { blob, size: data.byteLength };
}

/**
 * Keep a stream of `size` bytes — an upload — without holding it in memory.
 * Refused up front when the disk cannot take it; a stream that ends short or
 * runs long is discarded.
 */
export async function putBlobStream(stream: ReadableStream<Uint8Array>, size: number): Promise<{ blob: string; size: number }> {
	if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid file size');
	ensureDiskSpace(attachmentStoreDir(), size);
	mkdirSync(tempDir(), { recursive: true });
	const temp = join(tempDir(), crypto.randomUUID());
	const writer = Bun.file(temp).writer();
	const hasher = new Bun.CryptoHasher('sha256');
	let written = 0;
	try {
		const reader = stream.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value?.byteLength) continue;
			written += value.byteLength;
			if (written > size) throw new Error('Received more bytes than the declared size');
			hasher.update(value);
			writer.write(value);
		}
		await writer.end();
		if (written !== size) throw new Error(`Incomplete upload: received ${written} of ${size} bytes`);
	} catch (error) {
		try { await writer.end(); } catch { /* already closed */ }
		rmSync(temp, { force: true });
		throw error;
	}
	const blob = hasher.digest('hex');
	settle(temp, blob);
	return { blob, size };
}

export function readBlob(blob: string): Buffer {
	return readFileSync(blobPath(blob));
}

// ── Folders ──────────────────────────────────────────────────────────────────

export interface FolderEntry {
	/** Relative path inside the folder, `/`-separated. */
	path: string;
	blob: string;
	size: number;
	mediaType: string;
}

export interface FolderManifest {
	name: string;
	entries: FolderEntry[];
}

/** How every folder manifest starts, so one is told from a JSON file someone attached. */
const MANIFEST_MARK = '{"clopenFolder":1,';

/** A relative path that stays inside its folder, `/`-separated; null when it would not. */
function safeRelativePath(path: string): string | null {
	const parts = path.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.');
	if (parts.length === 0 || parts.some((part) => part === '..' || part.includes('\0'))) return null;
	const joined = parts.join('/');
	return isAbsolute(joined) ? null : joined;
}

/** Keep a folder whose files are already stored; returns the manifest's id, total size and file count. */
export function putFolder(name: string, entries: FolderEntry[]): { blob: string; size: number; count: number } {
	const clean: FolderEntry[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		const path = safeRelativePath(entry.path);
		if (!path) throw new Error(`Unsafe path in folder: ${entry.path}`);
		if (!hasBlob(entry.blob)) throw new Error(`${path} has not been uploaded`);
		if (seen.has(path)) continue;
		seen.add(path);
		clean.push({ path, blob: entry.blob, size: blobSize(entry.blob), mediaType: entry.mediaType || 'application/octet-stream' });
	}
	clean.sort((a, b) => a.path.localeCompare(b.path));
	const manifest: FolderManifest = { name: basename(name.trim()) || 'folder', entries: clean };
	const body = JSON.stringify({ clopenFolder: 1, ...manifest });
	const { blob } = putBlob(new TextEncoder().encode(body));
	return { blob, size: clean.reduce((total, entry) => total + entry.size, 0), count: clean.length };
}

/** The first `bytes` of a stored file as text — enough to read a header without the whole file. */
export function readBlobHead(blob: string, bytes: number): string {
	let fd: number | null = null;
	try {
		fd = openSync(blobPath(blob), 'r');
		const head = Buffer.alloc(bytes);
		const read = readSync(fd, head, 0, bytes, 0);
		return head.subarray(0, read).toString('utf8');
	} catch {
		return '';
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

/** Whether a stored file is a folder manifest, from its first bytes. */
function isFolderManifest(blob: string): boolean {
	return readBlobHead(blob, MANIFEST_MARK.length) === MANIFEST_MARK;
}

export function readFolder(blob: string): FolderManifest | null {
	if (!isFolderManifest(blob)) return null;
	try {
		const manifest = JSON.parse(readBlob(blob).toString('utf8')) as FolderManifest;
		return Array.isArray(manifest?.entries) ? { name: manifest.name, entries: manifest.entries } : null;
	} catch {
		return null;
	}
}

// ── A chat's own copies ──────────────────────────────────────────────────────

const EXTENSION_BY_TYPE: Record<string, string> = {
	'image/jpeg': '.jpg',
	'image/png': '.png',
	'image/gif': '.gif',
	'image/webp': '.webp',
	'application/pdf': '.pdf',
	'text/plain': '.txt',
	'text/markdown': '.md',
	'audio/ogg': '.ogg',
	'audio/mpeg': '.mp3',
	'video/mp4': '.mp4'
};

/** A file name that is safe on every OS and keeps its extension. */
export function safeName(name: string | null | undefined, mediaType: string): string {
	const base = basename(name?.trim() || 'attachment').replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '-').slice(0, 120) || 'attachment';
	if (mediaType === FOLDER_MEDIA_TYPE) return base;
	return extname(base) ? base : `${base}${EXTENSION_BY_TYPE[mediaType] ?? ''}`;
}

/** A chat's own attachment folder under its working root. */
export function chatAttachmentsDir(root: string, chatSessionId: string): string {
	return join(root, ATTACHMENTS_DIR, chatSessionId.replace(/[^\w-]+/g, '_') || 'chat');
}

/** The folder ignores itself, so copies never show up in git or in a checkpoint. */
function ignoreClopenDir(root: string): void {
	const ignore = join(root, '.clopen', '.gitignore');
	if (!existsSync(ignore)) {
		mkdirSync(dirname(ignore), { recursive: true });
		writeFileSync(ignore, '*\n');
	}
}

/** Copy a stored file, as a clone where the filesystem can. */
function copyOut(blob: string, target: string): void {
	ensureDiskSpace(target, blobSize(blob));
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(blobPath(blob), target, constants.COPYFILE_FICLONE);
	// The store is read-only; the chat's copy is the chat's to change.
	chmodSync(target, 0o644);
}

/**
 * The chat's own copy of a stored file or folder, made the first time it is
 * needed: an absolute path under `chatAttachmentsDir`. The same stored file
 * in the same chat is the same copy; in another chat it is another copy.
 */
export function copyForChat(root: string, chatSessionId: string, blob: string, name: string | null, mediaType: string): string {
	ignoreClopenDir(root);
	const dir = chatAttachmentsDir(root, chatSessionId);
	const target = join(dir, `${blob.slice(0, 12)}-${safeName(name, mediaType)}`);
	if (existsSync(target)) return target;

	if (mediaType !== FOLDER_MEDIA_TYPE) {
		copyOut(blob, target);
		return target;
	}

	const manifest = readFolder(blob);
	if (!manifest) throw new Error('The attached folder could not be read');
	// Built aside and moved into place, so a half-copied folder is never seen.
	const building = `${target}.${crypto.randomUUID()}.partial`;
	try {
		for (const entry of manifest.entries) {
			const path = safeRelativePath(entry.path);
			if (!path) continue;
			const destination = normalize(join(building, ...path.split('/')));
			if (!destination.startsWith(building + sep)) continue;
			copyOut(entry.blob, destination);
		}
		mkdirSync(building, { recursive: true });
		renameSync(building, target);
	} catch (error) {
		rmSync(building, { recursive: true, force: true });
		throw error;
	}
	return target;
}

/** Record that a chat uses these stored files — a folder's files with it. */
export function recordUse(chatSessionId: string, blobs: string[]): void {
	const all = new Set<string>();
	for (const blob of blobs) {
		if (!isBlobId(blob)) continue;
		all.add(blob);
		for (const entry of readFolderIfManifest(blob)) all.add(entry.blob);
	}
	if (all.size === 0) return;
	try {
		attachmentRefQueries.add(chatSessionId, all);
	} catch (error) {
		debug.warn('chat', 'Recording which attachments a chat uses failed:', error);
	}
}

/** A folder's files when `blob` is a folder manifest, nothing otherwise. */
function readFolderIfManifest(blob: string): FolderEntry[] {
	return readFolder(blob)?.entries.filter((entry) => isBlobId(entry.blob)) ?? [];
}

/** A deleted chat's copies and its claim on the stored files. */
export function releaseChat(chatSessionId: string, root: string | null): void {
	try {
		attachmentRefQueries.removeSession(chatSessionId);
	} catch (error) {
		debug.warn('chat', `Forgetting the attachments of ${chatSessionId} failed:`, error);
	}
	if (!root) return;
	try {
		rmSync(chatAttachmentsDir(root, chatSessionId), { recursive: true, force: true });
	} catch (error) {
		debug.warn('chat', `Removing the attachment copies of ${chatSessionId} failed:`, error);
	}
}

// ── Cleanup ──────────────────────────────────────────────────────────────────

/** Long enough for any message box to send what it uploaded. */
export const UNUSED_GRACE_MS = 24 * 60 * 60 * 1000;

interface StoredFile {
	blob: string;
	bytes: number;
	modifiedAt: number;
}

function listStored(): StoredFile[] {
	const root = attachmentStoreDir();
	if (!existsSync(root)) return [];
	const files: StoredFile[] = [];
	for (const shard of readdirSync(root)) {
		if (shard === 'tmp' || shard.length !== 2) continue;
		let names: string[];
		try {
			names = readdirSync(join(root, shard));
		} catch {
			continue;
		}
		for (const name of names) {
			if (!isBlobId(name)) continue;
			try {
				const stats = statSync(join(root, shard, name));
				files.push({ blob: name, bytes: allocatedBytes(stats), modifiedAt: stats.mtimeMs });
			} catch { /* gone meanwhile */ }
		}
	}
	return files;
}

/**
 * Stored files no chat uses and nothing waiting to be sent names, older than
 * the grace period. `inUse` is what message boxes and queues hold right now.
 */
export function unusedStoredFiles(inUse: Iterable<string>, now = Date.now()): StoredFile[] {
	const used = attachmentRefQueries.allBlobs();
	for (const blob of inUse) {
		used.add(blob);
		for (const entry of readFolderIfManifest(blob)) used.add(entry.blob);
	}
	return listStored().filter((file) => !used.has(file.blob) && now - file.modifiedAt > UNUSED_GRACE_MS);
}

/** Delete stored files no chat uses; leftovers of interrupted uploads too. */
export function removeUnusedStoredFiles(inUse: Iterable<string>): { removed: number; freedBytes: number } {
	let removed = 0;
	let freedBytes = 0;
	for (const file of unusedStoredFiles(inUse)) {
		try {
			const path = blobPath(file.blob);
			// Stored read-only; Windows will not delete a read-only file.
			chmodSync(path, 0o644);
			rmSync(path, { force: true });
			removed++;
			freedBytes += file.bytes;
		} catch (error) {
			debug.warn('chat', `Removing unused attachment ${file.blob} failed:`, error);
		}
	}
	const temp = tempDir();
	if (existsSync(temp)) {
		for (const name of readdirSync(temp)) {
			const path = join(temp, name);
			try {
				const stats = statSync(path);
				if (Date.now() - stats.mtimeMs < UNUSED_GRACE_MS) continue;
				rmSync(path, { force: true });
				removed++;
				freedBytes += allocatedBytes(stats);
			} catch { /* gone meanwhile */ }
		}
	}
	return { removed, freedBytes };
}

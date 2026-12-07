/**
 * The attachment store keeps every file once and gives every chat its own
 * copy: what one chat's agent does to its copy never reaches another chat,
 * and the stored original never changes.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, initializeDatabase } from '$backend/database';
import { attachmentRefQueries, projectQueries, sessionQueries } from '$backend/database/queries';
import {
	blobPath,
	chatAttachmentsDir,
	copyForChat,
	FOLDER_MEDIA_TYPE,
	putBlob,
	putBlobStream,
	putFolder,
	readFolder,
	recordUse,
	releaseChat,
	UNUSED_GRACE_MS,
	unusedStoredFiles
} from './attachment-store';

let root: string;
let projectId: string;
const created: string[] = [];

/** Bytes no other test (or run) stores, so its stored file is this test's alone. */
function unique(label: string): Uint8Array {
	return new TextEncoder().encode(`${label} ${crypto.randomUUID()}`);
}

function stream(bytes: Uint8Array, chunk = 3): ReadableStream<Uint8Array> {
	let at = 0;
	return new ReadableStream({
		pull(controller) {
			if (at >= bytes.length) return controller.close();
			controller.enqueue(bytes.subarray(at, at + chunk));
			at += chunk;
		}
	});
}

function newSession(): string {
	const id = sessionQueries.create({ project_id: projectId, started_at: new Date().toISOString() } as never).id;
	return id;
}

beforeAll(async () => {
	await initializeDatabase();
	root = mkdtempSync(join(tmpdir(), 'clopen-attachment-store-'));
	projectId = projectQueries.create({ name: 'attachment-store', path: root, created_at: new Date().toISOString(), last_opened_at: new Date().toISOString() } as never).id;
});

afterAll(() => {
	sessionQueries.deleteAllByProjectId(projectId);
	projectQueries.deleteProject(projectId);
	for (const blob of created) rmSync(blobPath(blob), { force: true });
	rmSync(root, { recursive: true, force: true });
	closeDatabase();
});

describe('storing', () => {
	it('keeps the same bytes once, read-only', () => {
		const bytes = unique('same');
		const first = putBlob(bytes);
		const second = putBlob(bytes);
		created.push(first.blob);
		expect(second.blob).toBe(first.blob);
		expect(first.size).toBe(bytes.length);
		expect(statSync(blobPath(first.blob)).mode & 0o222).toBe(0);
	});

	it('streams an upload to the same id the bytes hash to', async () => {
		const bytes = unique('streamed');
		const streamed = await putBlobStream(stream(bytes), bytes.length);
		created.push(streamed.blob);
		expect(streamed.blob).toBe(putBlob(bytes).blob);
	});

	it('refuses an upload that ends short or runs long', async () => {
		const bytes = unique('wrong size');
		await expect(putBlobStream(stream(bytes), bytes.length + 5)).rejects.toThrow(/Incomplete upload/);
		await expect(putBlobStream(stream(bytes), bytes.length - 5)).rejects.toThrow(/more bytes/);
	});
});

describe('every chat gets its own copy', () => {
	it('so editing or deleting it in one chat leaves the other chat and the original alone', () => {
		const bytes = unique('shared report');
		const { blob } = putBlob(bytes);
		created.push(blob);
		const a = copyForChat(root, 'chat-a', blob, 'report.txt', 'text/plain');
		const b = copyForChat(root, 'chat-b', blob, 'report.txt', 'text/plain');
		expect(a).not.toBe(b);
		expect(a.startsWith(chatAttachmentsDir(root, 'chat-a'))).toBe(true);

		writeFileSync(a, 'rewritten by the agent in chat A');
		expect(readFileSync(b)).toEqual(Buffer.from(bytes));
		expect(readFileSync(blobPath(blob))).toEqual(Buffer.from(bytes));

		unlinkSync(a);
		expect(existsSync(b)).toBe(true);
	});

	it('and the same file in the same chat is the same copy', () => {
		const { blob } = putBlob(unique('twice'));
		created.push(blob);
		expect(copyForChat(root, 'chat-c', blob, 'x.txt', 'text/plain')).toBe(copyForChat(root, 'chat-c', blob, 'x.txt', 'text/plain'));
	});

	it('copies a folder as a real folder, every file in its place', () => {
		const one = putBlob(unique('one'));
		const two = putBlob(unique('two'));
		created.push(one.blob, two.blob);
		const folder = putFolder('project', [
			{ path: 'README.md', blob: one.blob, size: 0, mediaType: 'text/markdown' },
			{ path: 'src/app.ts', blob: two.blob, size: 0, mediaType: 'text/plain' }
		]);
		created.push(folder.blob);
		expect(folder.count).toBe(2);
		expect(folder.size).toBe(one.size + two.size);
		expect(readFolder(folder.blob)?.name).toBe('project');
		const copy = copyForChat(root, 'chat-d', folder.blob, 'project', FOLDER_MEDIA_TYPE);
		expect(readFileSync(join(copy, 'src', 'app.ts'))).toEqual(readFileSync(blobPath(two.blob)));
		expect(existsSync(join(copy, 'README.md'))).toBe(true);
	});

	it('refuses a folder entry that would land outside it, or one never uploaded', () => {
		const { blob } = putBlob(unique('escape'));
		created.push(blob);
		expect(() => putFolder('x', [{ path: '../outside.txt', blob, size: 0, mediaType: 'text/plain' }])).toThrow(/Unsafe path/);
		expect(() => putFolder('x', [{ path: 'a.txt', blob: '0'.repeat(64), size: 0, mediaType: 'text/plain' }])).toThrow(/not been uploaded/);
	});

	it('tells a folder from a JSON file someone attached', () => {
		const { blob } = putBlob(new TextEncoder().encode(JSON.stringify({ name: 'x', entries: [], nonce: crypto.randomUUID() })));
		created.push(blob);
		expect(readFolder(blob)).toBeNull();
	});
});

describe('cleanup', () => {
	it('removes only stored files no chat and no message box uses, once they are old enough', () => {
		const session = newSession();
		const used = putBlob(unique('used')).blob;
		const waiting = putBlob(unique('waiting in a box')).blob;
		const unused = putBlob(unique('unused')).blob;
		const fresh = putBlob(unique('just uploaded')).blob;
		created.push(used, waiting, unused, fresh);
		recordUse(session, [used]);
		const old = (Date.now() - UNUSED_GRACE_MS - 60_000) / 1000;
		for (const blob of [used, waiting, unused]) utimesSync(blobPath(blob), old, old);

		const listed = new Set(unusedStoredFiles([waiting]).map((file) => file.blob));
		expect(listed.has(unused)).toBe(true);
		expect(listed.has(used)).toBe(false);
		expect(listed.has(waiting)).toBe(false);
		expect(listed.has(fresh)).toBe(false);
	});

	it('forgets a deleted chat and removes its copies, so its files become unused', () => {
		const session = newSession();
		const { blob } = putBlob(unique('of a deleted chat'));
		created.push(blob);
		const copy = copyForChat(root, session, blob, 'note.txt', 'text/plain');
		recordUse(session, [blob]);
		expect(attachmentRefQueries.allBlobs().has(blob)).toBe(true);

		releaseChat(session, root);
		expect(existsSync(copy)).toBe(false);
		expect(attachmentRefQueries.allBlobs().has(blob)).toBe(false);
	});
});

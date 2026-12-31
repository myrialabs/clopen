/**
 * One file on disk as a checkpoint keeps it: its content, and what it is.
 *
 * Content alone brought a script back that could not be run any more, a private
 * `.env` back readable by everyone, and a symbolic link back as a copy of the
 * file it pointed to. A link's content is where it points: following it would
 * record, and later overwrite, a file that may be outside the project.
 */

import fs from 'fs/promises';
import type { FileMode } from '$shared/types/database/schema';
import { blobStore } from './blob-store';

/** The permissions of an ordinary file, which are not worth noting. */
export const PLAIN_MODE = 0o644;

/** Path → mode, for the files that are not plain. */
export type FileModes = Record<string, FileMode>;

export interface FileEntry {
	hash: string;
	/** Absent for a plain file, and on Windows, which has no permission bits. */
	mode?: FileMode;
}

/** Read a file (or link) and keep its content. Null for anything else, like a folder. */
export async function readEntry(fullPath: string): Promise<FileEntry | null> {
	const stat = await fs.lstat(fullPath);
	if (stat.isSymbolicLink()) {
		return { hash: await blobStore.storeBlob(Buffer.from(await fs.readlink(fullPath))), mode: 'link' };
	}
	if (!stat.isFile()) return null;
	const { hash } = await blobStore.hashFile(fullPath);
	const bits = stat.mode & 0o777;
	return process.platform === 'win32' || bits === PLAIN_MODE ? { hash } : { hash, mode: bits };
}

/** What to write where: the content, and the modes on either side of the change. */
export interface EntryWrite {
	hash: string;
	/** What the file has to be; absent when plain or not known. */
	mode?: FileMode;
	/** What is there now, as far as it was recorded. */
	replaces?: FileMode;
}

/** Put an entry in place. The folder has to exist. */
export async function writeEntry(fullPath: string, write: EntryWrite): Promise<void> {
	const content = await blobStore.readBlob(write.hash);
	if (write.mode === 'link') {
		await fs.rm(fullPath, { force: true });
		await fs.symlink(content.toString('utf8'), fullPath);
		return;
	}
	// Writing to a link writes to the file it points to.
	if (write.replaces === 'link') await fs.rm(fullPath, { force: true });

	// A file that got other permissions with its new content gets the old ones back.
	const bits = write.mode ?? (typeof write.replaces === 'number' ? PLAIN_MODE : undefined);
	// From the start, so a private file is at no moment readable by others.
	await fs.writeFile(fullPath, content, bits === undefined ? undefined : { mode: bits });
	if (bits !== undefined && process.platform !== 'win32') await fs.chmod(fullPath, bits);
}

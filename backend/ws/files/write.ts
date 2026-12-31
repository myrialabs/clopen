/**
 * Files Write Operations
 *
 * HTTP endpoints for modifying files and directories:
 * - Write file
 * - Create file
 * - Create directory
 * - Rename file/directory
 * - Duplicate file/directory
 * - Upload file
 * - Delete file/directory
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { debug } from '$shared/utils/logger';
import {
	writeFileOperation,
	createFileOperation,
	createDirectoryOperation,
	renameOperation,
	duplicateOperation,
	deleteOperation
} from '../../files/file-operations';
import { createArchiveOperation, extractArchiveOperation } from '../../files/file-archive';
import { stat as fsStat, readdir as fsReaddir, rename as fsRename } from 'node:fs/promises';
import { snapshotService } from '../../snapshot/snapshot-service';
import { resolveFilePath } from './path-access';
import { projectAtFolder, protectedFolderReason } from '../../projects/folder-guard';
import { moveProject } from '../../projects/move';
import { basename, dirname } from 'node:path';

export const writeHandler = createRouter()
	// Write file operation
	.http('files:write-file', {
		data: t.Object({
			filePath: t.String(),
			content: t.String(),
			// Optimistic concurrency token: the disk mtime the client's buffer is
			// based on. When present and it no longer matches disk, the write is
			// rejected instead of overwriting newer content. Omit to force-write.
			baseModified: t.Optional(t.String())
		}),
		response: t.Object({
			message: t.String(),
			size: t.Number(),
			modified: t.String()
		})
	}, async ({ data }) => {
		const filePath = await resolveFilePath(data.filePath);
		debug.log('file', 'Write file operation:', {
			filePath,
			contentLength: data.content.length
		});
		return await snapshotService.asUser([filePath], () => writeFileOperation(filePath, data.content, data.baseModified));
	})

	// Create file operation
	.http('files:create-file', {
		data: t.Object({
			filePath: t.String(),
			content: t.Optional(t.String())
		}),
		response: t.Object({
			message: t.String(),
			path: t.String(),
			size: t.Number(),
			modified: t.String()
		})
	}, async ({ data }) => {
		const filePath = await resolveFilePath(data.filePath);
		return await snapshotService.asUser([filePath], () => createFileOperation(filePath, data.content));
	})

	// Create directory operation
	.http('files:create-directory', {
		data: t.Object({
			dirPath: t.String()
		}),
		response: t.Object({
			message: t.String(),
			path: t.String(),
			modified: t.String()
		})
	}, async ({ data }) => {
		// FolderBrowser creates candidate project folders here, inside or
		// outside any existing project.
		const dirPath = await resolveFilePath(data.dirPath);
		return await createDirectoryOperation(dirPath);
	})

	// Rename operation
	.http('files:rename', {
		data: t.Object({
			oldPath: t.String(),
			newPath: t.String()
		}),
		response: t.Object({
			message: t.String(),
			oldPath: t.String(),
			newPath: t.String(),
			modified: t.String()
		})
	}, async ({ data }) => {
		const oldPath = await resolveFilePath(data.oldPath);
		const newPath = await resolveFilePath(data.newPath);
		return await snapshotService.asUser([oldPath, newPath], () => renameOperation(oldPath, newPath));
	})

	// Duplicate operation
	.http('files:duplicate', {
		data: t.Object({
			sourcePath: t.String(),
			targetPath: t.String()
		}),
		response: t.Object({
			message: t.String(),
			sourcePath: t.String(),
			targetPath: t.String(),
			size: t.Number(),
			modified: t.String()
		})
	}, async ({ data }) => {
		const sourcePath = await resolveFilePath(data.sourcePath);
		const targetPath = await resolveFilePath(data.targetPath);
		return await snapshotService.asUser([targetPath], () => duplicateOperation(sourcePath, targetPath));
	})

	// Uploads moved to the HTTP route POST /api/files/upload — the WS path
	// kept getting dropped by the Vite dev proxy with `write EPIPE` on
	// sustained binary transfers (any chunk size). See backend/http/files-upload.ts.

	// Compress operation — pack files/directories into an archive (zip/tar/7z)
	.http('files:zip', {
		data: t.Object({
			sourcePaths: t.Array(t.String()),
			targetPath: t.String(),
			format: t.Optional(t.Union([
				t.Literal('zip'),
				t.Literal('tar'),
				t.Literal('tar.gz'),
				t.Literal('tar.zst'),
				t.Literal('7z')
			])),
			method: t.Optional(t.Union([t.Literal('store'), t.Literal('deflate'), t.Literal('zstd')])),
			level: t.Optional(t.Number()),
			password: t.Optional(t.String())
		}),
		response: t.Object({
			message: t.String(),
			path: t.String(),
			size: t.Number(),
			modified: t.String()
		})
	}, async ({ data }) => {
		if (data.sourcePaths.length === 0) {
			throw new Error('At least one source path is required');
		}
		const resolvedSources: string[] = [];
		for (const p of data.sourcePaths) {
			resolvedSources.push(await resolveFilePath(p));
		}
		const resolvedTarget = await resolveFilePath(data.targetPath);
		return await snapshotService.asUser([resolvedTarget], () => createArchiveOperation(resolvedSources, resolvedTarget, {
			format: data.format,
			method: data.method,
			level: data.level,
			password: data.password
		}));
	})

	// Extract operation — extract any supported archive into a target directory
	.http('files:extract', {
		data: t.Object({
			archivePath: t.String(),
			targetDir: t.String(),
			password: t.Optional(t.String())
		}),
		response: t.Object({
			message: t.String(),
			path: t.String(),
			entries: t.Number(),
			modified: t.String()
		})
	}, async ({ data }) => {
		const archivePath = await resolveFilePath(data.archivePath);
		const targetDir = await resolveFilePath(data.targetDir);
		return await snapshotService.asUser([targetDir], () => extractArchiveOperation(archivePath, targetDir, data.password));
	})

	// Delete operation
	.http('files:delete', {
		data: t.Object({
			filePath: t.String(),
			force: t.Optional(t.Boolean())
		}),
		response: t.Object({
			message: t.String(),
			path: t.String()
		})
	}, async ({ data }) => {
		const filePath = await resolveFilePath(data.filePath);
		return await snapshotService.asUser([filePath], () => deleteOperation(filePath, data.force));
	})

	// Delete an empty directory from FolderBrowser. Restricted to:
	// - real directory (not a file)
	// - empty contents (no force, no recursive)
	// - shared guard (outside all projects, or inside the user's own project)
	.http('files:delete-directory', {
		data: t.Object({
			dirPath: t.String()
		}),
		response: t.Object({
			message: t.String(),
			path: t.String()
		})
	}, async ({ data }) => {
		const dirPath = await resolveFilePath(data.dirPath);

		const stats = await fsStat(dirPath);
		if (!stats.isDirectory()) {
			throw new Error('Path is not a directory');
		}
		const reason = protectedFolderReason(dirPath);
		if (reason) throw new Error(`This folder cannot be deleted: ${reason}.`);
		const entries = await fsReaddir(dirPath);
		if (entries.length > 0) {
			throw new Error('Directory is not empty');
		}

		return await deleteOperation(dirPath, false);
	})

	// Rename a directory from FolderBrowser (e.g. fix typo on a candidate
	// project folder). Restricted to real directories on both sides. Uses
	// fs.rename directly
	// because Bun.file(...).exists() returns false for directories, which
	// makes the generic renameOperation unusable here.
	//
	// A folder that is a project moves WITH its project (the picker sends a
	// listed project through projects:rename; one removed from the list but
	// kept for restoring lands here). A folder holding a project, the home
	// folder and Clopen's data never move.
	.http('files:rename-directory', {
		data: t.Object({
			oldPath: t.String(),
			newPath: t.String()
		}),
		response: t.Object({
			message: t.String(),
			oldPath: t.String(),
			newPath: t.String(),
			modified: t.String()
		})
	}, async ({ data }) => {
		const oldPath = await resolveFilePath(data.oldPath);
		const newPath = await resolveFilePath(data.newPath);

		let oldStats;
		try {
			oldStats = await fsStat(oldPath);
		} catch {
			throw new Error('Source path does not exist');
		}
		if (!oldStats.isDirectory()) {
			throw new Error('Source path is not a directory');
		}

		const project = projectAtFolder(oldPath);
		if (project) {
			if (dirname(newPath) !== dirname(oldPath)) throw new Error('A project folder can only be renamed in place.');
			const outcome = await moveProject(project.id, { kind: 'rename', name: basename(newPath) });
			if (outcome.status === 'busy') {
				throw new Error('This folder is a project with chats or terminals still running. Stop them and try again.');
			}
			return {
				message: 'Directory renamed successfully',
				oldPath,
				newPath: outcome.project.path,
				modified: (await fsStat(outcome.project.path)).mtime.toISOString()
			};
		}
		const reason = protectedFolderReason(oldPath);
		if (reason) throw new Error(`This folder cannot be renamed: ${reason}.`);

		// Reject only when the destination is a genuinely different entry. On
		// case-insensitive filesystems (default on macOS and Windows) a
		// case-only rename like "Foo" -> "foo" makes the destination resolve to
		// the same inode as the source, so allow that case through.
		try {
			const newStats = await fsStat(newPath);
			const sameEntry = newStats.ino === oldStats.ino && newStats.dev === oldStats.dev;
			if (!sameEntry) {
				throw new Error('Destination path already exists');
			}
		} catch (err) {
			if (err instanceof Error && err.message === 'Destination path already exists') {
				throw err;
			}
			// fsStat threw because newPath does not exist — that is what we want.
		}

		await snapshotService.asUser([oldPath, newPath], () => fsRename(oldPath, newPath));
		const newStats = await fsStat(newPath);

		return {
			message: 'Directory renamed successfully',
			oldPath,
			newPath,
			modified: newStats.mtime.toISOString()
		};
	})



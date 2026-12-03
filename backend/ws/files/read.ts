/**
 * Files Read Operations
 *
 * HTTP endpoints for reading files and directories:
 * - List file tree
 * - Browse path (for FolderBrowser)
 * - List directory contents
 * - Read file contents (text)
 * - Read file content (binary)
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { debug } from '$shared/utils/logger';
import {
	buildFileTree,
	listDirectoryContents,
	readFileContents
} from '../../files/file-reading';
import { handlePathBrowsing } from '../../files/path-browsing';
import { readSqlitePreview } from '../../files/sqlite-preview';
import { gitService } from '../../git/git-service';
import { findRepoForFile } from '../../git/nested-repos';
import { projectQueries } from '../../database/queries/project-queries';
import { isAbsolute, relative } from 'node:path';
import { requireProjectAccess } from '../access';
import {
	filterAccessibleExpandedPaths,
	resolveFilePath,
	requireWorkspaceRoot
} from './path-access';

// Bun-compatible existsSync implementation
async function existsSync(path: string): Promise<boolean> {
	try {
		const file = Bun.file(path);
		await file.stat();
		return true;
	} catch {
		return false;
	}
}

export const readHandler = createRouter()
	// List files as file tree
	.http('files:list-tree', {
		data: t.Object({
			project_path: t.String(),
			expanded: t.Optional(t.String()) // comma-separated paths
		}),
		response: t.Recursive((Self) =>
			t.Union([
				// File node
				t.Object({
					name: t.String(),
					type: t.Literal('file'),
					path: t.String(),
					size: t.Optional(t.Number()),
					modified: t.String(),
					extension: t.Optional(t.String()),
					error: t.Optional(t.String())
				}),
				// Directory node
				t.Object({
					name: t.String(),
					type: t.Literal('directory'),
					path: t.String(),
					modified: t.String(),
					children: t.Optional(t.Array(Self)),
					error: t.Optional(t.String())
				})
			])
		)
	}, async ({ data }) => {
		// The requested root, not the project's: for a worktree these differ, and
		// listing the project would hand back the main tree's files and paths.
		const { root: projectPath } = requireWorkspaceRoot(data.project_path);

		if (!(await existsSync(projectPath))) {
			throw new Error('Project path does not exist');
		}

		// Parse expanded paths parameter
		let expandedPaths: Set<string> | undefined;

		if (data.expanded) {
			// Split comma-separated paths and create Set
			const paths = data.expanded
				.split(',')
				.map((p: string) => p.trim())
				.filter(Boolean);
			expandedPaths = new Set(paths);
		}
		expandedPaths = await filterAccessibleExpandedPaths(projectPath, expandedPaths);

		const fileTree = await buildFileTree(projectPath, 3, 0, expandedPaths);
		return fileTree as any;
	})

	// Browse path (for FolderBrowser)
	.http('files:browse-path', {
		data: t.Object({
			path: t.String()
		}),
		response: t.Object({
			name: t.String(),
			type: t.Union([t.Literal('file'), t.Literal('directory'), t.Literal('drive')]),
			path: t.String(),
			modified: t.Optional(t.String()),
			size: t.Optional(t.Number()),
			extension: t.Optional(t.String()),
			children: t.Optional(
				t.Array(
					t.Object({
						name: t.String(),
						type: t.Union([t.Literal('file'), t.Literal('directory')]),
						path: t.String(),
						modified: t.Optional(t.String()),
						size: t.Optional(t.Number()),
						extension: t.Optional(t.String())
					})
				)
			),
			error: t.Optional(t.String())
		})
	}, async ({ data }) => {
		// FolderBrowser uses this before a project exists, so it must be able to
		// browse roots like "home", "drives", ".", and arbitrary candidate paths.
		const requestedPath = data.path === 'home'
			? (process.env.HOME || process.env.USERPROFILE || process.cwd())
			: (data.path === '.' || data.path === '' ? process.cwd() : data.path);
		const guardedPath = data.path === 'drives'
			? 'drives'
			: await resolveFilePath(requestedPath);
		const result = await handlePathBrowsing(guardedPath);
		return result;
	})

	// List directory contents
	.http('files:list-directory', {
		data: t.Object({
			dir_path: t.String()
		}),
		response: t.Array(
			t.Recursive((Self) =>
				t.Object({
					name: t.String(),
					type: t.Union([t.Literal('file'), t.Literal('directory')]),
					path: t.String(),
					size: t.Optional(t.Number()),
					modified: t.String(),
					extension: t.Optional(t.String()),
					children: t.Optional(t.Array(Self))
				})
			)
		)
	}, async ({ data }) => {
		const dirPath = await resolveFilePath(data.dir_path);
		const result = await listDirectoryContents(dirPath);
		return result;
	})

	// Read file contents (text)
	.http('files:read-file', {
		data: t.Object({
			file_path: t.String()
		}),
		response: t.Object({
			content: t.String(),
			size: t.Number(),
			modified: t.String(),
			extension: t.String(),
			encoding: t.Optional(t.String()),
			isBinary: t.Optional(t.Boolean()),
			mimeType: t.Optional(t.String()),
			error: t.Optional(t.String())
		})
	}, async ({ data }) => {
		const filePath = await resolveFilePath(data.file_path);
		const result = await readFileContents(filePath);
		return result;
	})

	/**
	 * Size and modification time of several files at once, without their
	 * contents. The Files panel's safety-net check on focus uses it to re-read
	 * only the open tabs whose file actually changed, instead of downloading
	 * every open file again on every alt-tab. `modified` is in the same format
	 * `files:read-file` returns, so the two compare directly.
	 */
	.http('files:read-stats', {
		data: t.Object({
			file_paths: t.Array(t.String())
		}),
		response: t.Array(t.Object({
			/** The path as requested. */
			path: t.String(),
			exists: t.Boolean(),
			size: t.Optional(t.Number()),
			modified: t.Optional(t.String())
		}))
	}, async ({ data }) => {
		return await Promise.all(data.file_paths.map(async (requested) => {
			try {
				const stats = await Bun.file(await resolveFilePath(requested)).stat();
				if (!stats.isFile()) return { path: requested, exists: false };
				return { path: requested, exists: true, size: stats.size, modified: stats.mtime.toISOString() };
			} catch {
				return { path: requested, exists: false };
			}
		}));
	})

	// A SQLite file's tables and first rows, for its preview (read-only)
	.http('files:sqlite-preview', {
		data: t.Object({
			path: t.String(),
			object: t.Optional(t.String())
		}),
		response: t.Object({
			objects: t.Array(t.Object({ name: t.String(), type: t.Union([t.Literal('table'), t.Literal('view')]) })),
			object: t.Union([t.String(), t.Null()]),
			columns: t.Array(t.String()),
			rows: t.Array(t.Array(t.Union([t.String(), t.Number(), t.Null()]))),
			rowCount: t.Union([t.Number(), t.Null()])
		})
	}, async ({ data }) => {
		const filePath = await resolveFilePath(data.path);
		return readSqlitePreview(filePath, data.object);
	})

	// Read file content at a git ref (e.g. HEAD) for diff comparison
	.http('files:read-file-at', {
		data: t.Object({
			projectId: t.String(),
			// Workspace root the file lives in; absent means the project itself.
			rootPath: t.Optional(t.String()),
			filePath: t.String(),
			ref: t.Optional(t.String())
		}),
		response: t.Object({
			content: t.Union([t.String(), t.Null()]),
			ref: t.String()
		})
	}, async ({ data }) => {
		// A worktree is its own checkout, so the gutter diff has to resolve
		// against the tree the file is in rather than the project's.
		const { root } = data.rootPath
			? requireWorkspaceRoot(data.rootPath)
			: { root: requireProjectAccess(data.projectId).path };

		const ref = data.ref || 'HEAD';

		// Make filePath relative to the workspace root for `git show`
		let relativePath = data.filePath;
		if (isAbsolute(data.filePath)) {
			relativePath = relative(root, data.filePath);
		}
		// Normalize path separators for git
		relativePath = relativePath.replace(/\\/g, '/');

		// Route to the nested repo that owns the file (if any) — the outer
		// repo's `git show HEAD:file` returns nothing for files tracked
		// inside a nested repo and gitignored by the parent, so the editor
		// gutter diff would silently go empty for subrepo files without this.
		const repo = await findRepoForFile(root, relativePath);
		const cwd = repo?.repoPath ?? root;
		const gitFilePath = repo?.relativeFilePath ?? relativePath;

		const content = await gitService.getFileAtRef(cwd, ref, gitFilePath);
		return { content, ref };
	})

	// Read file content (binary - for images, etc.) as base64
	.http('files:read-content', {
		data: t.Object({
			path: t.String()
		}),
		response: t.Object({
			content: t.String(), // Base64 encoded binary content
			contentType: t.String(),
			// Disk mtime + size — used by the image editor as an optimistic
			// concurrency token and to report compression savings.
			modified: t.Optional(t.String()),
			size: t.Optional(t.Number())
		})
	}, async ({ data }) => {
		const path = await resolveFilePath(data.path);

		// Read file as binary
		const file = Bun.file(path);

		// Check if file exists
		const exists = await file.exists();
		if (!exists) {
			throw new Error('File not found');
		}

		// Get file as ArrayBuffer and convert to base64
		const arrayBuffer = await file.arrayBuffer();
		const base64 = Buffer.from(arrayBuffer).toString('base64');

		// Detect content type
		const contentType = file.type || 'application/octet-stream';

		const stats = await file.stat();

		return {
			content: base64,
			contentType,
			modified: stats.mtime.toISOString(),
			size: stats.size
		};
	});

/**
 * One path's history: the commits that changed a file or folder, and who
 * last changed each line of a file.
 */

import { t } from 'elysia';
import path from 'node:path';
import { stat } from 'node:fs/promises';
import { createRouter } from '$shared/utils/ws-server';
import { gitService } from '../../git/git-service';
import { resolvePathInRepo } from './repo-context';

/** Editor buffers past this size are not blamed — the result would not be read. */
const MAX_BLAME_CONTENT = 2 * 1024 * 1024;

const PathCommitSchema = t.Object({
	hash: t.String(),
	hashShort: t.String(),
	author: t.String(),
	authorEmail: t.String(),
	date: t.String(),
	message: t.String(),
	parents: t.Array(t.String()),
	refs: t.Optional(t.Array(t.String())),
	paths: t.Array(t.String())
});

const BlameSchema = t.Object({
	commits: t.Array(t.Object({
		hash: t.String(),
		author: t.String(),
		authorEmail: t.String(),
		time: t.Number(),
		summary: t.String(),
		uncommitted: t.Boolean()
	})),
	lines: t.Array(t.Number())
});

export const historyHandler = createRouter()
	.http('git:path-history', {
		data: t.Object({
			projectId: t.String(),
			/** Workspace-relative path of a file or folder. */
			filePath: t.String(),
			limit: t.Optional(t.Number()),
			skip: t.Optional(t.Number())
		}),
		response: t.Object({
			commits: t.Array(PathCommitSchema),
			hasMore: t.Boolean(),
			/** The nested repo that owns the path, for `git:diff-commit`. */
			repoPath: t.Optional(t.String())
		})
	}, async ({ data, conn }) => {
		const target = await resolvePathInRepo(conn, data.projectId, data.filePath);
		const isDirectory = await stat(path.join(target.cwd, target.relativePath))
			.then((s) => s.isDirectory())
			.catch(() => false);
		const limit = Math.min(Math.max(data.limit ?? 50, 1), 200);
		const result = await gitService.getPathHistory(target.cwd, target.relativePath, isDirectory, limit, data.skip ?? 0);
		const nested = path.resolve(target.cwd) !== path.resolve(target.root);
		return { ...result, ...(nested && { repoPath: target.cwd }) };
	})

	.http('git:blame', {
		data: t.Object({
			projectId: t.String(),
			/** Workspace-relative path of a file. */
			filePath: t.String(),
			/** The editor's text, when it differs from the file on disk. */
			contents: t.Optional(t.String())
		}),
		response: t.Object({
			/** Null when the file has no history: untracked, too large, or no commits yet. */
			blame: t.Union([BlameSchema, t.Null()]),
			repoPath: t.Optional(t.String())
		})
	}, async ({ data, conn }) => {
		const target = await resolvePathInRepo(conn, data.projectId, data.filePath);
		const nested = path.resolve(target.cwd) !== path.resolve(target.root);
		const repo = nested ? { repoPath: target.cwd } : {};
		if (data.contents !== undefined && data.contents.length > MAX_BLAME_CONTENT) return { blame: null, ...repo };
		const blame = await gitService.blame(target.cwd, target.relativePath, data.contents);
		return { blame, ...repo };
	});

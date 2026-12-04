import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { execGit } from '../../git/git-executor';
import { withIgnoredPath } from '../../git/gitignore';
import { findRepoForFile } from '../../git/nested-repos';
import { requireProjectWorkspace } from '../access';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'path';

export const ignoredHandler = createRouter()
	.http('git:ignored-paths', {
		data: t.Object({
			projectId: t.String()
		}),
		response: t.Object({
			ignored: t.Array(t.String())
		})
	}, async ({ data, conn }) => {
		const { root } = requireProjectWorkspace(conn, data.projectId);
		const ignored: string[] = [];

		try {
			const isRepo = await execGit(['rev-parse', '--is-inside-work-tree'], root, 5_000)
				.then(r => r.exitCode === 0)
				.catch(() => false);

			if (!isRepo) return { ignored };

			// Get ignored files (leaf paths)
			const filesResult = await execGit(
				['ls-files', '--others', '--ignored', '--exclude-standard'],
				root,
				30_000
			);
			if (filesResult.exitCode === 0) {
				const sep = root.includes('\\') ? '\\' : '/';
				for (const line of filesResult.stdout.split('\n')) {
					const relPath = line.trim();
					if (!relPath) continue;
					ignored.push(path.join(root, relPath.replace(/\//g, sep)));
				}
			}

			// Get ignored directories (shown with --directory flag)
			const dirsResult = await execGit(
				['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'],
				root,
				30_000
			);
			if (dirsResult.exitCode === 0) {
				const seen = new Set(ignored);
				const sep = root.includes('\\') ? '\\' : '/';
				for (const line of dirsResult.stdout.split('\n')) {
					const relPath = line.trim().replace(/\/$/, '');
					if (!relPath) continue;
					const absPath = path.join(root, relPath.replace(/\//g, sep));
					if (!seen.has(absPath)) {
						ignored.push(absPath);
						seen.add(absPath);
					}
				}
			}
		} catch {
			// If git fails, return empty
		}

		return { ignored };
	})

	// Ignore one untracked path from the Git panel. The entry goes into the
	// `.gitignore` of the repository that owns the file — a nested repo's own,
	// not the outer one, which would not stop the inner repo from showing it.
	.http('git:ignore-path', {
		data: t.Object({
			projectId: t.String(),
			filePath: t.String()
		}),
		response: t.Object({ added: t.Boolean() })
	}, async ({ data, conn }) => {
		const { root } = requireProjectWorkspace(conn, data.projectId);
		const repo = await findRepoForFile(root, data.filePath);
		const repoRoot = repo?.repoPath ?? root;
		const relativePath = (repo?.relativeFilePath ?? data.filePath).replace(/\\/g, '/');

		const segments = relativePath.split('/');
		if (!relativePath || path.isAbsolute(relativePath) || segments.includes('..') || segments[0] === '.git') {
			throw new Error('The path must be inside the repository');
		}

		const gitignorePath = path.join(repoRoot, '.gitignore');
		const current = existsSync(gitignorePath) ? await readFile(gitignorePath, 'utf8') : '';
		const next = withIgnoredPath(current, relativePath);
		if (next !== null) await writeFile(gitignorePath, next);
		return { added: next !== null };
	});

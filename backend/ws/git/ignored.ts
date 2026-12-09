import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { ignoreEntryFor } from '$shared/utils/gitignore-pattern';
import type { GitIgnoreRule } from '$shared/types/git';
import { execGit } from '../../git/git-executor';
import { gitService } from '../../git/git-service';
import { parseCheckIgnore, withIgnoreEntry, withoutIgnoreRule } from '../../git/gitignore';
import { requireProjectWorkspace } from '../access';
import { gitRepoContext, resolvePathInRepo, withRepoLock, type PathInRepo } from './repo-context';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'path';

const UNTRACK = { category: 'staging', label: 'Stopping tracking', queue: true } as const;

const IgnoreRuleSchema = t.Object({
	source: t.String(),
	sourcePath: t.String(),
	line: t.Number(),
	pattern: t.String(),
	removable: t.Boolean()
});

async function isInsideWorkTree(cwd: string): Promise<boolean> {
	return execGit(['rev-parse', '--is-inside-work-tree'], cwd, 5_000)
		.then((result) => result.exitCode === 0)
		.catch(() => false);
}

async function isDirectoryPath(target: PathInRepo): Promise<boolean> {
	return stat(path.join(target.cwd, target.relativePath)).then((s) => s.isDirectory()).catch(() => false);
}

/** `.git/info/exclude` of the repo — the common dir's, inside a worktree. */
async function excludeFilePath(cwd: string): Promise<string> {
	const result = await execGit(['rev-parse', '--git-path', 'info/exclude'], cwd, 5_000);
	if (result.exitCode !== 0) throw new Error('Not a git repository');
	return path.resolve(cwd, result.stdout.trim());
}

/** How an ignore file reads in a message: project-relative when it is in the project. */
function displayPath(root: string, absolute: string): string {
	const relative = path.relative(root, absolute);
	return !relative || relative.startsWith('..') || path.isAbsolute(relative) ? absolute : relative.replace(/\\/g, '/');
}

/**
 * The rule ignoring a path, tracked or not. `--no-index` because a tracked
 * file is never reported otherwise, and "it matches a rule but git still
 * tracks it" is exactly what the user needs to hear.
 */
async function findIgnoreRule(target: PathInRepo, isDirectory: boolean): Promise<GitIgnoreRule | null> {
	const query = `${target.relativePath}${isDirectory ? '/' : ''}`;
	const result = await execGit(['check-ignore', '-v', '-z', '--no-index', '--stdin'], target.cwd, {
		timeout: 10_000,
		stdin: `${query}\0`,
		okExitCodes: [1]
	});
	const match = parseCheckIgnore(result.stdout)[0];
	if (!match) return null;

	const sourcePath = path.resolve(target.cwd, match.source);
	const inRepo = sourcePath.startsWith(path.resolve(target.cwd) + path.sep);
	const removable =
		(inRepo && path.basename(sourcePath) === '.gitignore') ||
		sourcePath === (await excludeFilePath(target.cwd).catch(() => ''));
	return {
		source: displayPath(target.root, sourcePath),
		sourcePath,
		line: match.line,
		pattern: match.pattern,
		removable
	};
}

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

	// What the Files and Git menus need to offer the right actions for a path:
	// whether git tracks it, and which rule (if any) ignores it.
	.http('git:path-info', {
		data: t.Object({
			projectId: t.String(),
			filePath: t.String()
		}),
		response: t.Object({
			isRepo: t.Boolean(),
			tracked: t.Boolean(),
			isDirectory: t.Boolean(),
			ignoredBy: t.Union([IgnoreRuleSchema, t.Null()])
		})
	}, async ({ data, conn }) => {
		const target = await resolvePathInRepo(conn, data.projectId, data.filePath);
		const isDirectory = await isDirectoryPath(target);
		if (!(await isInsideWorkTree(target.cwd))) {
			return { isRepo: false, tracked: false, isDirectory, ignoredBy: null };
		}
		const [tracked, ignoredBy] = await Promise.all([
			gitService.isTracked(target.cwd, target.relativePath),
			findIgnoreRule(target, isDirectory)
		]);
		return { isRepo: true, tracked, isDirectory, ignoredBy };
	})

	// Ignore a path. The entry goes into the ignore file of the repository that
	// owns it — a nested repo's own, not the outer one, which would not stop
	// the inner repo from showing it. `local` writes `.git/info/exclude`, which
	// is never committed. `untrack` also takes the path out of the index first:
	// an ignore rule has no effect on a file git already tracks.
	.http('git:ignore-path', {
		data: t.Object({
			projectId: t.String(),
			filePath: t.String(),
			kind: t.Optional(t.Union([t.Literal('path'), t.Literal('name'), t.Literal('extension')])),
			scope: t.Optional(t.Union([t.Literal('shared'), t.Literal('local')])),
			untrack: t.Optional(t.Boolean())
		}),
		response: t.Object({
			added: t.Boolean(),
			entry: t.String(),
			/** The ignore file written, project-relative. */
			file: t.String(),
			untracked: t.Boolean(),
			/** Git still tracks the path, so the new rule does not apply to it yet. */
			stillTracked: t.Boolean()
		})
	}, async ({ data, conn }) => {
		const target = await resolvePathInRepo(conn, data.projectId, data.filePath);
		const isDirectory = await isDirectoryPath(target);
		const entry = ignoreEntryFor(target.relativePath, data.kind ?? 'path', isDirectory);
		if (!entry) throw new Error('This path has no extension to ignore by');

		if (data.untrack) {
			const ctx = gitRepoContext(conn, data.projectId, undefined, target.cwd);
			await withRepoLock(ctx, UNTRACK, () => gitService.untrackPath(target.cwd, target.relativePath));
		}

		const ignoreFile = data.scope === 'local'
			? await excludeFilePath(target.cwd)
			: path.join(target.cwd, '.gitignore');
		const current = existsSync(ignoreFile) ? await readFile(ignoreFile, 'utf8') : '';
		const next = withIgnoreEntry(current, entry);
		if (next !== null) {
			await mkdir(path.dirname(ignoreFile), { recursive: true });
			await writeFile(ignoreFile, next);
		}

		const stillTracked = !data.untrack && await gitService.isTracked(target.cwd, target.relativePath).catch(() => false);
		return {
			added: next !== null,
			entry,
			file: displayPath(target.root, ignoreFile),
			untracked: !!data.untrack,
			stillTracked
		};
	})

	// Take a path out of the index without touching any ignore file — for a
	// path a rule already covers, which git keeps tracking regardless.
	.http('git:untrack-path', {
		data: t.Object({
			projectId: t.String(),
			filePath: t.String()
		}),
		response: t.Object({ ok: t.Boolean() })
	}, async ({ data, conn }) => {
		const target = await resolvePathInRepo(conn, data.projectId, data.filePath);
		const ctx = gitRepoContext(conn, data.projectId, undefined, target.cwd);
		await withRepoLock(ctx, UNTRACK, () => gitService.untrackPath(target.cwd, target.relativePath));
		return { ok: true };
	})

	// Delete the rule that ignores a path. Only from the repo's own ignore
	// files: a global excludes file belongs to the user's other repos too. The
	// rule is re-read here rather than taken from the client, so a file edited
	// since the menu opened never loses the wrong line.
	.http('git:unignore-path', {
		data: t.Object({
			projectId: t.String(),
			filePath: t.String()
		}),
		response: t.Object({
			removed: IgnoreRuleSchema,
			/** Another rule that still ignores the path, if any. */
			stillIgnoredBy: t.Union([IgnoreRuleSchema, t.Null()])
		})
	}, async ({ data, conn }) => {
		const target = await resolvePathInRepo(conn, data.projectId, data.filePath);
		const isDirectory = await isDirectoryPath(target);
		const rule = await findIgnoreRule(target, isDirectory);
		if (!rule) throw new Error('No rule ignores this path');
		if (!rule.removable) throw new Error(`The rule is in ${rule.source}, outside this repository`);

		const current = await readFile(rule.sourcePath, 'utf8');
		const next = withoutIgnoreRule(current, rule.line, rule.pattern);
		if (next === null) throw new Error(`${rule.source} changed — open it and remove the rule by hand`);
		await writeFile(rule.sourcePath, next);

		return { removed: rule, stillIgnoredBy: await findIgnoreRule(target, isDirectory) };
	});

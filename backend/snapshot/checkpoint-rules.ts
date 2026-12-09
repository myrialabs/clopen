/**
 * What a checkpoint keeps beyond what git keeps.
 *
 * `.gitignore` answers "what should not be committed", which is not the
 * question a checkpoint asks. `.env`, local config, notes and agent folders
 * are ignored precisely because they are personal — and they are what hurts
 * most when a turn deletes them and a restore has nothing to bring back. So a
 * checkpoint takes the files git ignores too, minus three kinds that are never
 * worth keeping:
 *
 *  - generated: the file watcher's layered policy (watch-ignore.ts) — dependency
 *    stores, build output, caches, virtualenvs — so the two agree.
 *  - churn: files a running process keeps rewriting ({@link CHURN_RULES}). They
 *    would show up as changes no turn made, and putting back a database a dev
 *    server holds open corrupts it.
 *  - bulk: an ignored folder holding more than {@link MAX_IGNORED_FILES} files
 *    (uploads, datasets). Hashing it every turn would slow every turn down.
 *
 * `.clopenignore` at the project root, in gitignore syntax, has the last word:
 * a pattern leaves files out of checkpoints — ignored or not — and `!pattern`
 * keeps one the defaults skip (`!dev.db`, `!logs/`). It is read for
 * checkpoints only; worktree copies and the Git panel do not consult it.
 */

import fs from 'fs/promises';
import path from 'path';
import { GitignoreFilter } from './gitignore';
import { isIgnoredName, isMarkedOutputDir } from '../files/watch-ignore';

export const CLOPENIGNORE_FILE = '.clopenignore';

/** An ignored folder with more files than this is left out whole. */
export const MAX_IGNORED_FILES = 5000;

/** Ignored files a running process keeps rewriting, in gitignore syntax. */
const CHURN_RULES = [
	'*.log',
	'*.pid',
	'*.sock',
	// Local databases and their journals: live files a restore must not touch.
	'*.db',
	'*.db-journal',
	'*.db-wal',
	'*.db-shm',
	'*.sqlite',
	'*.sqlite-journal',
	'*.sqlite-wal',
	'*.sqlite-shm',
	'*.sqlite3',
	'*.sqlite3-journal',
	'*.sqlite3-wal',
	'*.sqlite3-shm',
	'logs/',
	'tmp/',
	'temp/'
].join('\n');

export class CheckpointRules {
	private readonly churn = new GitignoreFilter();
	/** Folder → left out, per question: by `.clopenignore` alone, or with the churn defaults too. */
	private readonly userExcludedDirs = new Map<string, boolean>();
	private readonly ignoredExcludedDirs = new Map<string, boolean>();

	private constructor(private readonly user: GitignoreFilter) {
		this.churn.addLines(CHURN_RULES);
	}

	/** The rules for `projectRoot`, with its `.clopenignore` if it has one. */
	static async load(projectRoot: string): Promise<CheckpointRules> {
		const user = new GitignoreFilter();
		try {
			user.addLines(await fs.readFile(path.join(projectRoot, CLOPENIGNORE_FILE), 'utf-8'));
		} catch {
			// No .clopenignore: the defaults alone
		}
		return new CheckpointRules(user);
	}

	/** Whether `.clopenignore` speaks about a path: `true` leave out, `false` keep, `null` silent. */
	userVerdict(relativePath: string, isDirectory: boolean): boolean | null {
		return this.user.isEmpty ? null : this.user.match(relativePath, isDirectory);
	}

	/**
	 * Whether `.clopenignore` leaves out a file git keeps. A folder it leaves
	 * out takes everything inside with it, as in git.
	 */
	excludesKept(relativePath: string): boolean {
		if (this.user.isEmpty) return false;
		return this.excludedByAncestor(relativePath, false) || this.user.match(relativePath, false) === true;
	}

	/**
	 * Whether a path git ignores belongs in a checkpoint. `siblingNames` are
	 * the entries beside a directory, which decide whether an ambiguous name
	 * (`target/`, `bin/`) is build output there.
	 */
	keepsIgnored(relativePath: string, isDirectory: boolean, siblingNames: readonly string[] = []): boolean {
		if (this.excludedByAncestor(relativePath, true)) return false;
		const verdict = this.userVerdict(relativePath, isDirectory);
		if (verdict !== null) return !verdict;

		const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
		if (isIgnoredName(name)) return false;
		if (isDirectory && isMarkedOutputDir(name, siblingNames)) return false;
		return this.churn.match(relativePath, isDirectory) !== true;
	}

	/**
	 * A parent folder the user left out — or, for a file git ignores, a churn
	 * folder (`logs/`) the user did not keep. Files git keeps answer to the
	 * user's rules alone: a committed `logs/README.md` stays.
	 */
	private excludedByAncestor(relativePath: string, ignored: boolean): boolean {
		if (!ignored && this.user.isEmpty) return false;
		const cache = ignored ? this.ignoredExcludedDirs : this.userExcludedDirs;
		let end = relativePath.indexOf('/');
		while (end !== -1) {
			const dir = relativePath.slice(0, end);
			let excluded = cache.get(dir);
			if (excluded === undefined) {
				const verdict = this.userVerdict(dir, true);
				excluded = verdict ?? (ignored && this.churn.match(dir, true) === true);
				cache.set(dir, excluded);
			}
			if (excluded) return true;
			end = relativePath.indexOf('/', end + 1);
		}
		return false;
	}
}

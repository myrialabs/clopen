import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafeGitRevish, assertSafeGitRemoteUrl } from '$backend/git/git-spawn-validation';
import { gitService } from '$backend/git/git-service';
import { getClopenDir } from '$backend/utils/paths';
import { getGitSyncDataDir } from './paths';
import type { GitSyncScope } from '$shared/types/git-sync';
import { emitGitSyncChanged } from './events';
import { startGitSyncSkillsWatcher } from './skills-watcher';
import {
	applyPortableSnapshot,
	applySkillsScopeSnapshot,
	isSensitivePortablePath,
	writePortableSnapshot,
	writeSkillsScopeSnapshot
} from './portable';
import type { GitFileChange } from '$shared/types/git';

const REPO_FOLDER = 'git-sync';
const STATE_FILE = 'git-sync-state.json';
const SKILLS_STATE_FILE = 'git-sync-skills-state.json';
const ACTIVE_SCOPE_FILE = 'git-sync-active-scope.json';
const ORIGIN = 'origin';
const MANIFEST = 'clopen-sync.json';
const NON_INTERACTIVE_GIT_ENV = { GIT_TERMINAL_PROMPT: '0' };

interface LocalSyncState {
	initialized: boolean;
	needsImport?: boolean;
	pendingPushBranches?: string[];
}

export interface GitSyncStatus {
	scope: GitSyncScope;
	configured: boolean;
	initialSync: boolean;
	needsImport: boolean;
	gitOperation: string | null;
	remoteHasConfig: boolean;
	localHasConfig: boolean;
	remoteUrl: string | null;
	branch: string | null;
	pushPending: boolean;
	branches: string[];
	remoteFiles: string[];
	ahead: number;
	behind: number;
	changes: Array<{ path: string; status: string; oldPath?: string }>;
	hasUncommitted: boolean;
	outOfScopeChanges: number;
	lastCommitHash: string | null;
	lastCommitMessage: string | null;
	skippedSensitive: number;
}

export interface GitSyncActionResult {
	message: string;
	status: GitSyncStatus;
	backupDir?: string;
}

let operationTail: Promise<void> = Promise.resolve();

function repoDirForScope(scope: GitSyncScope): string {
	const root = join(getGitSyncDataDir(), REPO_FOLDER);
	return scope === 'skills' ? join(root, 'skills') : root;
}

function repoDir(): string {
	return repoDirForScope(readActiveScope());
}

function activeScopePath(): string {
	return join(getGitSyncDataDir(), ACTIVE_SCOPE_FILE);
}

function readActiveScope(): GitSyncScope {
	try {
		const scope = (JSON.parse(readFileSync(activeScopePath(), 'utf8')) as { scope?: unknown }).scope;
		return scope === 'skills' ? 'skills' : 'root';
	} catch {
		return 'root';
	}
}

function writeActiveScope(scope: GitSyncScope): void {
	mkdirSync(getClopenDir(), { recursive: true });
	writeFileSync(activeScopePath(), JSON.stringify({ scope }) + '\n', { mode: 0o600 });
}

function statePath(scope = readActiveScope()): string {
	return join(getGitSyncDataDir(), scope === 'skills' ? SKILLS_STATE_FILE : STATE_FILE);
}

function readState(scope = readActiveScope()): LocalSyncState {
	try {
		const value = JSON.parse(readFileSync(statePath(scope), 'utf8')) as { initialized?: unknown; needsImport?: unknown; pendingPushBranches?: unknown };
		return {
			initialized: value.initialized === true,
			needsImport: value.needsImport === true,
			pendingPushBranches: Array.isArray(value.pendingPushBranches) ? value.pendingPushBranches.filter((branch): branch is string => typeof branch === 'string') : []
		};
	} catch {
		return { initialized: false, pendingPushBranches: [] };
	}
}

function writeState(state: Partial<LocalSyncState>, scope = readActiveScope()): void {
	mkdirSync(getClopenDir(), { recursive: true });
	writeFileSync(statePath(scope), JSON.stringify({ ...readState(scope), ...state }) + '\n', { mode: 0o600 });
}

function markPushPending(scope: GitSyncScope, branch: string | null, pending: boolean): void {
	if (!branch) return;
	const branches = new Set(readState(scope).pendingPushBranches ?? []);
	if (pending) branches.add(branch);
	else branches.delete(branch);
	writeState({ pendingPushBranches: [...branches] }, scope);
}

function writeScopeSnapshot(cwd: string, userId: string, scope: GitSyncScope): { skippedSensitive: number } {
	return scope === 'root' ? writePortableSnapshot(cwd, userId) : writeSkillsScopeSnapshot(cwd);
}

function safeRemoteUrl(rawUrl: string): string {
	const url = rawUrl.trim();
	assertSafeGitRemoteUrl(url);
	if (/^https:\/\//i.test(url)) {
		const parsed = new URL(url);
		if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
			throw new Error('Remote URL must not contain credentials, query parameters, or fragments.');
		}
		return parsed.toString().replace(/\/$/, '');
	}
	if (/^ssh:\/\//i.test(url)) {
		const parsed = new URL(url);
		if (!parsed.hostname || parsed.password || parsed.search || parsed.hash) {
			throw new Error('SSH remote URL must not contain a password, query parameters, or fragments.');
		}
		return url;
	}
	if (/^file:\/\//i.test(url)) {
		const parsed = new URL(url);
		if (parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.pathname) {
			throw new Error('File remote URL must point to a local or shared Git repository.');
		}
		return parsed.toString();
	}
	if (/^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+(?:\.git)?$/.test(url)) return url;
	throw new Error('Use an HTTPS or SSH Git remote URL.');
}

async function runGit(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
	const child = Bun.spawn(['git', ...args], {
		cwd,
		env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
		stdout: 'pipe',
		stderr: 'pipe'
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited
	]);
	if (exitCode !== 0) throw new Error(stderr.trim() || ('git ' + args[0] + ' failed.'));
	return { stdout, stderr };
}

async function assertBranchName(branch: string, cwd: string): Promise<void> {
	assertSafeGitRevish(branch, 'branch name');
	if (branch.length > 200) throw new Error('Branch name is too long.');
	await runGit(['check-ref-format', '--branch', branch], cwd);
}

async function withLock<T>(fn: () => Promise<T>): Promise<T> {
	const previous = operationTail;
	let release!: () => void;
	operationTail = new Promise<void>(resolve => (release = resolve));
	await previous;
	try {
		return await fn();
	} finally {
		release();
	}
}

function flattenChanges(status: Awaited<ReturnType<typeof gitService.getStatus>>): GitSyncStatus['changes'] {
	return [
		...status.conflicted.map(file => ({ ...file, status: 'Conflict' })),
		...status.staged.map(file => ({ ...file, status: file.indexStatus === 'D' ? 'Deleted' : 'Staged' })),
		...status.unstaged.map(file => ({ ...file, status: file.workingStatus === 'D' ? 'Deleted' : 'Changed' })),
		...status.untracked.map(file => ({ ...file, status: 'New' }))
	].map(({ path, oldPath, status }) => ({ path, ...(oldPath ? { oldPath } : {}), status }));
}

async function commitScopedChanges(cwd: string, scope: GitSyncScope, message: string, expectedChanges?: number): Promise<number> {
	if (!message.trim()) throw new Error('Enter a commit message.');
	const status = await gitService.getStatus(cwd);
	if (status.conflicted.length) throw new Error('Resolve Git conflicts before creating a commit.');
	const changes = flattenChanges(status);
	if (expectedChanges !== undefined && changes.length !== expectedChanges) throw new Error('Local changes changed. Review the list and try again.');
	const outsideScope = changes.filter(file => !isManagedPortablePath(file.path, scope) || (file.oldPath && !isManagedPortablePath(file.oldPath, scope)));
	if (outsideScope.length) throw new Error('Commit or remove changes outside the selected Git scope before syncing.');
	await gitService.stageFiles(cwd, changes.map(file => file.path));
	if (changes.length > 0) await gitService.commit(cwd, message.trim());
	return changes.length;
}

function isManagedPortablePath(path: string, scope: GitSyncScope = 'root'): boolean {
	if (scope === 'skills') return path === '.gitignore' || path === '.metadata.json' || (path.includes('/') && !isSensitivePortablePath(path));
	return path === '.gitignore' || path === MANIFEST || path === 'settings.json' || path === 'skill-settings.json'
		|| path.startsWith('profiles/') || path === 'profiles'
		|| path.startsWith('skills/') || path === 'skills'
		|| path.startsWith('rules/') || path === 'rules';
}

function isGeneratedSkillMetadataPath(path: string): boolean {
	return path.split('/').some(part => part === '.git' || part === '.git.disabled' || part === '.DS_Store');
}

async function lastCommit(cwd: string): Promise<{ hash: string; message: string } | null> {
	try {
		const result = await runGit(['log', '-1', '--format=%h%x1f%s'], cwd);
		const [hash, ...message] = result.stdout.trim().split('\x1f');
		return hash ? { hash, message: message.join('\x1f') } : null;
	} catch {
		return null;
	}
}

async function branchInfo(cwd: string): Promise<Awaited<ReturnType<typeof gitService.getBranches>>> {
	return gitService.getBranches(cwd, ORIGIN);
}

async function currentRemoteUrl(cwd: string): Promise<string | null> {
	const remotes = await gitService.getRemotes(cwd);
	const remote = remotes.find(item => item.name === ORIGIN);
	if (!remote) return null;
	const fetchUrl = safeRemoteUrl(remote.fetchUrl);
	if (remote.pushUrl) safeRemoteUrl(remote.pushUrl);
	return fetchUrl;
}

async function assertNoSensitiveTrackedFiles(cwd: string): Promise<void> {
	const result = await runGit(['ls-files', '-z'], cwd);
	const sensitive = result.stdout.split('\0').filter(isSensitivePortablePath);
	if (sensitive.length > 0) {
		throw new Error('Git Sync repository tracks credential-like file paths. Remove them and clean Git history before syncing.');
	}
}

async function refHasPortableConfig(cwd: string, ref: string): Promise<boolean> {
	try {
		await runGit(['cat-file', '-e', ref + ':' + MANIFEST], cwd);
		return true;
	} catch {
		return false;
	}
}

function remoteHasPortableConfig(cwd: string, branch: string): Promise<boolean> {
	return refHasPortableConfig(cwd, ORIGIN + '/' + branch);
}

async function assertRemoteHasNoSensitiveFiles(cwd: string, branch: string): Promise<void> {
	const tree = await runGit(['ls-tree', '-r', '--name-only', ORIGIN + '/' + branch], cwd);
	const sensitive = tree.stdout.split(/\r?\n/).filter(isSensitivePortablePath);
	if (sensitive.length > 0) throw new Error('Remote repository tracks credential-like file paths. Use a clean repository and remove them from Git history.');
}

async function remotePortableFiles(cwd: string, branch: string, hasConfig: boolean): Promise<string[]> {
	if (!hasConfig) return [];
	const tree = await runGit(['ls-tree', '-r', '--name-only', '-z', ORIGIN + '/' + branch], cwd);
	return tree.stdout.split('\0').filter(path => path && !isGeneratedSkillMetadataPath(path) && isManagedPortablePath(path)).sort();
}

async function remoteSkillFiles(cwd: string, branch: string): Promise<string[]> {
	const tree = await runGit(['ls-tree', '-r', '--name-only', '-z', ORIGIN + '/' + branch], cwd);
	return tree.stdout.split('\0').filter(path => path && path !== '.gitignore' && !isGeneratedSkillMetadataPath(path) && isManagedPortablePath(path, 'skills')).sort();
}

async function refHasSkillFiles(cwd: string, ref: string): Promise<boolean> {
	try {
		const tree = await runGit(['ls-tree', '-r', '--name-only', '-z', ref], cwd);
		return tree.stdout.split('\0').some(path => path && path !== '.gitignore' && !isGeneratedSkillMetadataPath(path) && isManagedPortablePath(path, 'skills'));
	} catch {
		return false;
	}
}

async function currentStatus(userId: string, scope = readActiveScope()): Promise<GitSyncStatus> {
	const cwd = repoDirForScope(scope);
	if (!existsSync(join(cwd, '.git'))) {
		return {
			scope,
			configured: false,
			initialSync: true,
			needsImport: false,
			gitOperation: null,
			remoteHasConfig: false,
			localHasConfig: false,
			remoteUrl: null,
			branch: null,
			pushPending: false,
			branches: [],
			remoteFiles: [],
			ahead: 0,
			behind: 0,
			changes: [],
			hasUncommitted: false,
			outOfScopeChanges: 0,
			lastCommitHash: null,
			lastCommitMessage: null,
			skippedSensitive: 0
		};
	}

	const remoteUrl = await currentRemoteUrl(cwd);
	await assertNoSensitiveTrackedFiles(cwd);
	const state = readState(scope);
	let needsImport = state.needsImport === true;
	const initialSync = !state.initialized && !needsImport;
	const [initialGitStatus, initialInfo, commit] = await Promise.all([
		gitService.getStatus(cwd),
		branchInfo(cwd),
		lastCommit(cwd)
	]);
	let info = initialInfo;
	const currentBranch = info.current;
	const localBranch = info.local.find(item => item.isCurrent);
	if (commit && currentBranch && localBranch && !localBranch.upstream && info.remote.some(item => item.name === ORIGIN + '/' + currentBranch)) {
		await gitService.setUpstream(cwd, currentBranch, ORIGIN, currentBranch);
		info = await branchInfo(cwd);
	}
	let gitStatus = initialGitStatus;
	if (info.operation || gitStatus.conflicted.length) {
		if (!needsImport) writeState({ ...state, needsImport: true });
		needsImport = true;
	}
	let skippedSensitive = 0;
	if (!initialSync && !needsImport) {
		skippedSensitive = (scope === 'root' ? writePortableSnapshot(cwd, userId) : writeSkillsScopeSnapshot(cwd)).skippedSensitive;
		gitStatus = await gitService.getStatus(cwd);
	}
	const changes = flattenChanges(gitStatus);
	const outOfScopeChanges = changes.filter(file => !isManagedPortablePath(file.path, scope) || (file.oldPath && !isManagedPortablePath(file.oldPath, scope))).length;
	const branch = info.current || null;
	const hasRemoteBranch = !!branch && info.remote.some(item => item.name === ORIGIN + '/' + branch);
	const remoteHasConfig = !!remoteUrl && !!branch && hasRemoteBranch && (scope === 'root'
		? await remoteHasPortableConfig(cwd, branch)
		: (await remoteSkillFiles(cwd, branch)).length > 0);
	if (remoteHasConfig && branch) await assertRemoteHasNoSensitiveFiles(cwd, branch);
	const localHasConfig = !!commit && (scope === 'root' ? await refHasPortableConfig(cwd, 'HEAD') : await refHasSkillFiles(cwd, 'HEAD'));
	return {
		scope,
		configured: true,
		initialSync,
		needsImport,
		gitOperation: info.operation ?? null,
		remoteHasConfig,
		localHasConfig,
		remoteUrl,
		branch,
		pushPending: !!branch && (state.pendingPushBranches ?? []).includes(branch),
		branches: [...new Set([
			...info.local.map(item => item.name),
			...info.remote.map(item => item.name).filter(name => name.startsWith(ORIGIN + '/') && name !== ORIGIN + '/HEAD').map(name => name.slice(ORIGIN.length + 1)),
			...(branch ? [branch] : [])
		])].sort(),
		remoteFiles: initialSync && branch && remoteHasConfig
			? scope === 'root' ? await remotePortableFiles(cwd, branch, remoteHasConfig) : await remoteSkillFiles(cwd, branch)
			: [],
		ahead: info.ahead,
		behind: info.behind,
		changes,
		hasUncommitted: changes.length > 0,
		outOfScopeChanges,
		lastCommitHash: commit?.hash ?? null,
		lastCommitMessage: commit?.message ?? null,
		skippedSensitive
	};
}

async function fetchAndPull(cwd: string, fetchRemote = true): Promise<void> {
	try {
		if (!await currentRemoteUrl(cwd)) throw new Error('Set a remote URL before pulling.');
		if (fetchRemote) await gitService.fetch(cwd, ORIGIN, NON_INTERACTIVE_GIT_ENV);
		const current = (await branchInfo(cwd)).current;
		if (current) await assertRemoteHasNoSensitiveFiles(cwd, current);
		const result = await gitService.pull(cwd, ORIGIN, undefined, 'rebase', false, NON_INTERACTIVE_GIT_ENV);
		if (!result.success) throw new Error(result.message || 'Git pull did not complete.');
	} catch (error) {
		const [info, status] = await Promise.all([branchInfo(cwd), gitService.getStatus(cwd)]);
		if (info.operation || status.conflicted.length) writeState({ ...readState(), needsImport: true });
		throw error;
	}
}

async function pushCurrent(cwd: string): Promise<void> {
	if (!await currentRemoteUrl(cwd)) throw new Error('Set a remote URL before pushing.');
	const info = await branchInfo(cwd);
	const local = info.local.find(branch => branch.isCurrent) ?? info.local.find(branch => branch.name === info.current);
	const result = await gitService.push(cwd, ORIGIN, info.current, false, { useUpstream: !!local?.upstream }, NON_INTERACTIVE_GIT_ENV);
	if (!result.success) throw new Error(result.message || 'Git push did not complete.');
}

async function assertClean(cwd: string): Promise<void> {
	const status = await gitService.getStatus(cwd);
	if (status.staged.length || status.unstaged.length || status.untracked.length || status.conflicted.length) {
		throw new Error('Pull is blocked while there are uncommitted changes. Commit them first.');
	}
}

async function restorePortableTreeToHead(cwd: string, scope: GitSyncScope): Promise<void> {
	const tracked = (await runGit(['ls-files', '-z'], cwd)).stdout
		.split('\0')
		.filter(path => path && isManagedPortablePath(path, scope))
		.map(path => ':(literal)' + path);
	if (tracked.length > 0) await runGit(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked], cwd);
	if (scope === 'skills') await runGit(['clean', '-fd', '--', '.'], cwd);
	else await runGit(['clean', '-fd', '--', 'settings.json', 'profiles', 'skills', 'rules', 'skill-settings.json', MANIFEST, '.gitignore'], cwd);
}

async function importFromRepo(userId: string): Promise<string> {
	const scope = readActiveScope();
	const cwd = repoDirForScope(scope);
	if (scope === 'root' && !existsSync(join(cwd, MANIFEST))) throw new Error('This branch has no Clopen portable config yet.');
	const previousState = readState(scope);
	writeState({ initialized: true, needsImport: true }, scope);
	try {
		const result = scope === 'root' ? applyPortableSnapshot(cwd, userId) : applySkillsScopeSnapshot(cwd);
		writeState({ initialized: true, needsImport: false }, scope);
		return result.backupDir;
	} catch (error) {
		writeState(previousState, scope);
		throw error;
	}
}

export const gitSyncService = {
	getRepoDir(scope?: GitSyncScope): string {
		return scope ? repoDirForScope(scope) : repoDir();
	},

	getActiveScope: readActiveScope,

	status(userId: string): Promise<GitSyncStatus> {
		startGitSyncSkillsWatcher();
		return withLock(() => currentStatus(userId));
	},

	async switchScope(userId: string, scope: GitSyncScope, remoteUrlInput = ''): Promise<GitSyncStatus> {
		return withLock(async () => {
			const requestedRemote = remoteUrlInput.trim();
			const requestedRemoteUrl = requestedRemote ? safeRemoteUrl(requestedRemote) : null;
			const cwd = repoDirForScope(scope);
			mkdirSync(getClopenDir(), { recursive: true });
			if (existsSync(cwd) && lstatSync(cwd).isSymbolicLink()) throw new Error('Git scope path cannot be a symlink.');

			const hasRepository = existsSync(join(cwd, '.git'));
			if (!hasRepository && !requestedRemoteUrl) {
				writeActiveScope(scope);
				return currentStatus(userId, scope);
			}
			const hasScopeState = existsSync(statePath(scope));
			if (!hasRepository) {
				mkdirSync(cwd, { recursive: true });
				await gitService.init(cwd, 'main');
				writeScopeSnapshot(cwd, userId, scope);
				writeState({ initialized: true, needsImport: false }, scope);
			} else if (!hasScopeState) {
				if (await lastCommit(cwd)) {
					writeState({ initialized: false, needsImport: false }, scope);
				} else {
					writeScopeSnapshot(cwd, userId, scope);
					writeState({ initialized: true, needsImport: false }, scope);
				}
			}

			if (requestedRemoteUrl) {
				const current = await currentRemoteUrl(cwd);
				if (!current) await gitService.addRemote(cwd, ORIGIN, requestedRemoteUrl);
				else if (current !== requestedRemoteUrl) await gitService.setRemoteUrl(cwd, ORIGIN, requestedRemoteUrl);
				await gitService.fetch(cwd, ORIGIN, NON_INTERACTIVE_GIT_ENV);
				const info = await branchInfo(cwd);
				const currentBranch = info.current;
				const hasRemoteBranch = !!currentBranch && info.remote.some(branch => branch.name === ORIGIN + '/' + currentBranch);
				if (currentBranch && hasRemoteBranch) {
					await gitService.setUpstream(cwd, currentBranch, ORIGIN, currentBranch);
				}
				if (!hasScopeState && currentBranch && hasRemoteBranch) {
					const hasRemoteConfig = scope === 'root'
						? await remoteHasPortableConfig(cwd, currentBranch)
						: (await remoteSkillFiles(cwd, currentBranch)).length > 0;
					if (hasRemoteConfig) writeState({ initialized: false, needsImport: false }, scope);
				}
			}

			writeActiveScope(scope);
			return currentStatus(userId, scope);
		});
	},

	async refresh(userId: string): Promise<GitSyncStatus> {
		startGitSyncSkillsWatcher();
		return withLock(async () => {
			const cwd = repoDir();
			if (existsSync(join(cwd, '.git')) && await currentRemoteUrl(cwd)) await gitService.fetch(cwd, ORIGIN, NON_INTERACTIVE_GIT_ENV);
			return currentStatus(userId);
		});
	},

	async configure(userId: string, remoteUrlInput: string, branchInput: string): Promise<GitSyncStatus> {
		return withLock(async () => {
			const remoteUrl = safeRemoteUrl(remoteUrlInput);
			const cwd = repoDir();
			mkdirSync(getClopenDir(), { recursive: true });
			await assertBranchName(branchInput, getClopenDir());

			if (existsSync(join(cwd, '.git'))) {
				const existing = await currentRemoteUrl(cwd);
				if (!existing) await gitService.addRemote(cwd, ORIGIN, remoteUrl);
				else if (existing !== remoteUrl) await gitService.setRemoteUrl(cwd, ORIGIN, remoteUrl);
				await gitService.fetch(cwd, ORIGIN, NON_INTERACTIVE_GIT_ENV);
				const info = await branchInfo(cwd);
				if (info.current !== branchInput) throw new Error('Use the branch selector to switch Git Sync branches.');
				if (info.remote.some(branch => branch.name === ORIGIN + '/' + branchInput)) {
					await gitService.setUpstream(cwd, branchInput, ORIGIN, branchInput);
				}
				const hasRemoteConfig = info.current
					? (readActiveScope() === 'root'
						? await remoteHasPortableConfig(cwd, info.current)
						: (await remoteSkillFiles(cwd, info.current)).length > 0)
					: false;
				if (!existing && hasRemoteConfig && !await lastCommit(cwd)) writeState({ initialized: false, needsImport: false });
				return currentStatus(userId);
			}

			if (existsSync(cwd)) {
				if (readdirSync(cwd).length > 0) throw new Error('The Git Sync folder exists and is not an empty repository.');
			} else {
				mkdirSync(cwd, { recursive: true });
			}

			try {
				await gitService.init(cwd, branchInput);
				await gitService.addRemote(cwd, ORIGIN, remoteUrl);
				await gitService.fetch(cwd, ORIGIN, NON_INTERACTIVE_GIT_ENV);
				const info = await branchInfo(cwd);
				const remoteRef = info.remote.find(branch => branch.name === (ORIGIN + '/' + branchInput));
				if (remoteRef) {
					await assertRemoteHasNoSensitiveFiles(cwd, branchInput);
					await runGit(['checkout', '-B', branchInput, remoteRef.name], cwd);
					await gitService.setUpstream(cwd, branchInput, ORIGIN, branchInput);
				} else if (info.remote.some(branch => branch.name !== (ORIGIN + '/HEAD'))) {
					const available = info.remote.map(branch => branch.name.replace(ORIGIN + '/', '')).filter(name => name !== 'HEAD');
					throw new Error('Branch "' + branchInput + '" not found. Remote branches: ' + available.join(', '));
				}
				writeState({ initialized: false, needsImport: false });
				return currentStatus(userId);
			} catch (error) {
				rmSync(cwd, { recursive: true, force: true });
				throw error;
			}
		});
	},

	async publishThisDevice(userId: string): Promise<GitSyncActionResult> {
		return withLock(async () => {
			const scope = readActiveScope();
			const cwd = repoDir();
			if (!existsSync(join(cwd, '.git'))) throw new Error('Connect a Git repository first.');
			if (readState().needsImport) throw new Error('Finish or abort the Git operation, then apply its resolved config.');
			const exported = writeScopeSnapshot(cwd, userId, scope);
			writeState({ initialized: true, needsImport: false });
			const status = await currentStatus(userId, scope);
			return {
				message: (scope === 'root' ? 'Portable config ready.' : 'Global skills ready.') + ' Review changes before committing.' + (exported.skippedSensitive ? ' Sensitive files were skipped.' : ''),
				status
			};
		});
	},

	async pull(userId: string): Promise<GitSyncActionResult> {
		return withLock(async () => {
			const scope = readActiveScope();
			const cwd = repoDir();
			if (!existsSync(join(cwd, '.git'))) throw new Error('Connect a Git repository first.');
			if (!await currentRemoteUrl(cwd)) throw new Error('Set a remote URL before pulling.');
			const state = readState();
			if (state.needsImport) throw new Error('Resolve the Git operation, then apply its config before pulling again.');
			if (!state.initialized) {
				await gitService.fetch(cwd, ORIGIN, NON_INTERACTIVE_GIT_ENV);
				await assertNoSensitiveTrackedFiles(cwd);
				const info = await branchInfo(cwd);
				const current = info.current;
				const remoteHasConfig = !!current && (scope === 'root'
					? await remoteHasPortableConfig(cwd, current)
					: (await remoteSkillFiles(cwd, current)).length > 0);
				if (!current || !remoteHasConfig) throw new Error('The remote has no config for this scope. Publish this device first.');
				if (!await lastCommit(cwd)) {
					await runGit(['clean', '-fd', '--', '.'], cwd);
					await runGit(['checkout', '-B', current, ORIGIN + '/' + current], cwd);
					await gitService.setUpstream(cwd, current, ORIGIN, current);
				} else {
					await assertClean(cwd);
					await fetchAndPull(cwd);
				}
				await assertNoSensitiveTrackedFiles(cwd);
				const backupDir = await importFromRepo(userId);
				return { message: scope === 'root' ? 'Portable config pulled and applied.' : 'Global skills pulled and applied.', status: await currentStatus(userId, scope), backupDir };
			}
			const status = await currentStatus(userId);
			if (status.hasUncommitted) throw new Error('Pull is blocked while there are uncommitted changes. Commit them first.');
			await fetchAndPull(cwd);
			await assertNoSensitiveTrackedFiles(cwd);
			const backupDir = await importFromRepo(userId);
			return { message: scope === 'root' ? 'Portable config pulled and applied.' : 'Global skills pulled and applied.', status: await currentStatus(userId, scope), backupDir };
		});
	},

	async commit(userId: string, message: string, push: boolean): Promise<GitSyncActionResult> {
		return withLock(async () => {
			const scope = readActiveScope();
			if (!message.trim()) throw new Error('Enter a commit message.');
			const cwd = repoDir();
			if (!existsSync(join(cwd, '.git'))) throw new Error('Connect a Git repository first.');
			const state = readState();
			if (state.needsImport) throw new Error('Resolve or abort the Git operation before committing.');
			if (!state.initialized) throw new Error('Publish this device or pull the remote config first.');
			writeScopeSnapshot(cwd, userId, scope);
			const dirty = await commitScopedChanges(cwd, scope, message);
			const branch = (await branchInfo(cwd)).current || null;
			if (dirty > 0 || push) markPushPending(scope, branch, true);
			if (push) {
				await pushCurrent(cwd);
				markPushPending(scope, branch, false);
			}
			return {
				message: dirty > 0 ? 'Committed ' + dirty + ' file change(s)' + (push ? ' and pushed.' : '.') : (push ? 'Pushed existing commits.' : 'No changes to commit.'),
				status: await currentStatus(userId)
			};
		});
	},

	async push(userId: string): Promise<GitSyncActionResult> {
		return withLock(async () => {
			const scope = readActiveScope();
			const cwd = repoDirForScope(scope);
			if (!existsSync(join(cwd, '.git'))) throw new Error('Connect a Git repository first.');
			if (!await currentRemoteUrl(cwd)) throw new Error('Set a remote URL before pushing.');
			const status = await currentStatus(userId, scope);
			if (status.needsImport) throw new Error('Resolve or abort the Git operation before pushing.');
			if (status.initialSync) throw new Error('Publish this device or pull the remote config first.');
			if (status.hasUncommitted) throw new Error('Commit local changes before pushing.');
			if (status.outOfScopeChanges > 0) throw new Error('Commit or remove changes outside the selected Git scope before pushing.');
			if (status.behind > 0) throw new Error('Pull remote changes before pushing.');
			if (!status.pushPending && status.ahead === 0 && !(status.localHasConfig && !status.remoteHasConfig)) {
				throw new Error('There are no local commits to push.');
			}
			markPushPending(scope, status.branch, true);
			await pushCurrent(cwd);
			markPushPending(scope, status.branch, false);
			return { message: 'Pushed local commits to the remote.', status: await currentStatus(userId, scope) };
		});
	},

	async discardLocalChanges(userId: string): Promise<GitSyncActionResult> {
		return withLock(async () => {
			const scope = readActiveScope();
			const cwd = repoDir();
			if (!existsSync(join(cwd, '.git'))) throw new Error('Connect a Git repository first.');
			const status = await currentStatus(userId, scope);
			if (status.needsImport) throw new Error('Resolve or abort the Git operation before discarding changes.');
			if (!status.hasUncommitted) throw new Error('There are no local changes to discard.');
			if (status.outOfScopeChanges > 0) throw new Error('Remove changes outside the selected Git scope manually before discarding.');
			if (!status.localHasConfig) throw new Error('No committed config exists for this scope. Publish this device and create a commit first.');
			await restorePortableTreeToHead(cwd, scope);
			const backupDir = await importFromRepo(userId);
			const message = scope === 'skills'
				? 'Local global skills restored to the last commit.'
				: 'Local portable config restored to the last commit.';
			return { message, status: await currentStatus(userId, scope), backupDir };
		});
	},

	async syncBothWays(userId: string, message: string, expectedChanges: number): Promise<GitSyncActionResult> {
		return withLock(async () => {
			const cwd = repoDir();
			if (!existsSync(join(cwd, '.git'))) throw new Error('Connect a Git repository first.');
			if (!await currentRemoteUrl(cwd)) throw new Error('Set a remote URL before syncing.');
			const status = await currentStatus(userId);
			if (status.needsImport) throw new Error('Resolve or abort the Git operation before syncing.');
			if (status.initialSync) throw new Error('Publish this device or pull the remote config first.');
			if (status.outOfScopeChanges > 0) throw new Error('Commit or remove changes outside the selected Git scope before syncing.');
			if (!Number.isSafeInteger(expectedChanges) || expectedChanges < 0 || expectedChanges !== status.changes.length) {
				throw new Error('Local changes changed. Review the list and try again.');
			}
			const committed = status.hasUncommitted
				? await commitScopedChanges(cwd, status.scope, message, expectedChanges)
				: 0;

			await gitService.fetch(cwd, ORIGIN, NON_INTERACTIVE_GIT_ENV);
			let info = await branchInfo(cwd);
			let local = info.local.find(branch => branch.isCurrent) ?? info.local.find(branch => branch.name === info.current);
			const remoteBranchExists = !!info.current && info.remote.some(branch => branch.name === (ORIGIN + '/' + info.current));
			if (!local?.upstream && remoteBranchExists && info.current) {
				await gitService.setUpstream(cwd, info.current, ORIGIN, info.current);
				info = await branchInfo(cwd);
				local = info.local.find(branch => branch.isCurrent) ?? info.local.find(branch => branch.name === info.current);
			}

			let backupDir: string | undefined;
			if (local?.upstream) {
				await fetchAndPull(cwd, false);
				await assertNoSensitiveTrackedFiles(cwd);
				backupDir = await importFromRepo(userId);
			}
			const branch = (await branchInfo(cwd)).current || null;
			markPushPending(status.scope, branch, true);
			await pushCurrent(cwd);
			markPushPending(status.scope, branch, false);
			const messageParts = [
				...(committed > 0 ? ['Committed ' + committed + ' changed file(s).'] : []),
				...(backupDir ? ['Pulled and applied the selected scope.'] : []),
				'Pushed the merged result.'
			];
			return {
				message: messageParts.join(' '),
				status: await currentStatus(userId),
				...(backupDir ? { backupDir } : {})
			};
		});
	},

	async switchBranch(userId: string, branch: string): Promise<GitSyncActionResult> {
		return withLock(async () => {
			const cwd = repoDir();
			if (!existsSync(join(cwd, '.git'))) throw new Error('Connect a Git repository first.');
			await assertBranchName(branch, cwd);
			const status = await currentStatus(userId);
			if (status.needsImport) throw new Error('Resolve or abort the Git operation before switching branches.');
			if (status.hasUncommitted) throw new Error('Commit local changes before switching branches.');
			const remoteUrl = await currentRemoteUrl(cwd);
			if (remoteUrl) await gitService.fetch(cwd, ORIGIN, NON_INTERACTIVE_GIT_ENV);
			const info = await branchInfo(cwd);
			if (!info.local.some(item => item.name === branch)) {
				if (!remoteUrl) throw new Error('Set a remote URL before switching to a remote branch.');
				if (!info.remote.some(item => item.name === (ORIGIN + '/' + branch))) throw new Error('Branch "' + branch + '" was not found.');
				await gitService.createBranch(cwd, branch, ORIGIN + '/' + branch);
			} else {
				await gitService.switchBranch(cwd, branch);
			}
			if (info.remote.some(item => item.name === (ORIGIN + '/' + branch))) await gitService.setUpstream(cwd, branch, ORIGIN, branch);
			writeState({ initialized: false });
			const next = await currentStatus(userId);
			return { message: next.remoteHasConfig ? 'Switched branch. Choose whether to use its remote config or publish this device.' : 'Switched branch. It has no Clopen portable config yet.', status: next };
		});
	},

	async applyResolvedConfig(userId: string): Promise<GitSyncActionResult> {
		return withLock(async () => {
			const scope = readActiveScope();
			const cwd = repoDir();
			if (!existsSync(join(cwd, '.git'))) throw new Error('Connect a Git repository first.');
			if (!readState().needsImport) throw new Error('No resolved Git config is waiting to be applied.');
			const [info, gitStatus] = await Promise.all([branchInfo(cwd), gitService.getStatus(cwd)]);
			if (info.operation || gitStatus.conflicted.length) throw new Error('Finish or abort the Git operation before applying config.');
			await assertNoSensitiveTrackedFiles(cwd);
			const backupDir = await importFromRepo(userId);
			return { message: 'Resolved scope config applied.', status: await currentStatus(userId, scope), backupDir };
		});
	}
};

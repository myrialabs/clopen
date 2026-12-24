import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { closeDatabase, initializeDatabase } from '$backend/database';
import { settingsQueries } from '$backend/database/queries';
import { getClopenDir } from '$backend/utils/paths';
import { getSharedSkillsDir } from '$backend/skills/locations';
import { gitSyncService } from './service';

let testRoot = '';
let repoPath = '';
let statePath = '';
let skillsStatePath = '';
let activeScopePath = '';
let syncBackupsPath = '';
let testUserId = '';
let testSkillDir = '';

beforeAll(async () => {
	await initializeDatabase();
});

afterAll(() => {
	closeDatabase();
});

function runGit(args: string[], cwd: string): string {
	const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return result.stdout.toString();
}

function setupRepoPaths(): void {
	const clopenDir = getClopenDir();
	const syncDir = join(clopenDir, 'sync');
	const nextRepoPath = join(syncDir, 'git-sync');
	const nextStatePath = join(syncDir, 'git-sync-state.json');
	const nextSkillsStatePath = join(syncDir, 'git-sync-skills-state.json');
	const nextActiveScopePath = join(syncDir, 'git-sync-active-scope.json');
	const nextSyncBackupsPath = join(syncDir, 'git-sync-backups');
	if ([nextRepoPath, nextStatePath, nextSkillsStatePath, nextActiveScopePath, nextSyncBackupsPath].some(existsSync)) {
		throw new Error('Test Git Sync paths already exist; refusing to touch shared test data.');
	}
	repoPath = nextRepoPath;
	statePath = nextStatePath;
	skillsStatePath = nextSkillsStatePath;
	activeScopePath = nextActiveScopePath;
	syncBackupsPath = nextSyncBackupsPath;
	testRoot = mkdtempSync(join(getClopenDir(), 'git-sync-service-test-'));
}

afterEach(() => {
	if (repoPath) rmSync(repoPath, { recursive: true, force: true });
	if (statePath) rmSync(statePath, { force: true });
	if (skillsStatePath) rmSync(skillsStatePath, { force: true });
	if (activeScopePath) rmSync(activeScopePath, { force: true });
	if (syncBackupsPath) rmSync(syncBackupsPath, { recursive: true, force: true });
	if (testRoot) rmSync(testRoot, { recursive: true, force: true });
	if (testSkillDir) rmSync(testSkillDir, { recursive: true, force: true });
	if (testUserId) settingsQueries.delete('user:' + testUserId + ':settings');
	repoPath = '';
	statePath = '';
	skillsStatePath = '';
	activeScopePath = '';
	syncBackupsPath = '';
	testRoot = '';
	testSkillDir = '';
	testUserId = '';
});

describe('Git Sync repository setup', () => {
	test('connects to a remote with portable config and reports the remote file preview', async () => {
		setupRepoPaths();
		const remote = join(testRoot, 'remote.git');
		const seed = join(testRoot, 'seed');
		mkdirSync(seed);
		runGit(['init', '--bare', remote], testRoot);
		runGit(['init', '-b', 'main'], seed);
		runGit(['config', 'user.name', 'Git Sync Test'], seed);
		runGit(['config', 'user.email', 'git-sync-test@example.invalid'], seed);
		writeFileSync(join(seed, 'clopen-sync.json'), '{"format":"clopen-portable-config","version":1}\n');
		writeFileSync(join(seed, 'settings.json'), '{"theme":"dark"}\n');
		runGit(['add', 'clopen-sync.json', 'settings.json'], seed);
		runGit(['commit', '-m', 'seed config'], seed);
		runGit(['remote', 'add', 'origin', remote], seed);
		runGit(['push', '-u', 'origin', 'main'], seed);

		const status = await gitSyncService.configure('git-sync-test-user', pathToFileURL(remote).href, 'main');
		expect(status.configured).toBe(true);
		expect(status.initialSync).toBe(true);
		expect(status.remoteHasConfig).toBe(true);
		expect(status.branch).toBe('main');
		expect(status.remoteFiles).toContain('settings.json');
	});

	test('connects to an empty remote without inventing remote config', async () => {
		setupRepoPaths();
		const remote = join(testRoot, 'empty.git');
		runGit(['init', '--bare', remote], testRoot);

		const status = await gitSyncService.configure('git-sync-test-user', pathToFileURL(remote).href, 'main');
		expect(status.configured).toBe(true);
		expect(status.initialSync).toBe(true);
		expect(status.remoteHasConfig).toBe(false);
		expect(status.remoteFiles).toEqual([]);
		expect(status.branch).toBe('main');
	});

	test('creates a skills repo only after a remote is provided and keeps root history in place', async () => {
		setupRepoPaths();
		const remote = join(testRoot, 'root.git');
		const skillsRemote = join(testRoot, 'skills.git');
		runGit(['init', '--bare', remote], testRoot);
		runGit(['init', '--bare', skillsRemote], testRoot);
		testUserId = 'git-sync-scope-test-' + randomUUID();
		await gitSyncService.configure(testUserId, pathToFileURL(remote).href, 'main');
		runGit(['config', 'user.name', 'Git Sync Scope Test'], repoPath);
		runGit(['config', 'user.email', 'git-sync-scope-test@example.invalid'], repoPath);
		await gitSyncService.publishThisDevice(testUserId);
		await gitSyncService.commit(testUserId, 'root scope baseline', false);
		const rootHead = runGit(['rev-parse', 'HEAD'], repoPath).trim();

		const slug = 'scope-test-' + randomUUID().slice(0, 8);
		testSkillDir = join(getSharedSkillsDir(), slug);
		mkdirSync(testSkillDir, { recursive: true });
		writeFileSync(join(testSkillDir, 'SKILL.md'), '---\nname: Scope Test\n---\n');

		const skillsStatus = await gitSyncService.switchScope(testUserId, 'skills', '   ');
		const skillsRepo = gitSyncService.getRepoDir('skills');
		expect(skillsStatus.scope).toBe('skills');
		expect(skillsStatus.configured).toBe(false);
		expect(existsSync(join(skillsRepo, '.git'))).toBe(false);
		expect(runGit(['rev-parse', 'HEAD'], repoPath).trim()).toBe(rootHead);

		const connectedSkillsStatus = await gitSyncService.switchScope(testUserId, 'skills', pathToFileURL(skillsRemote).href);
		expect(connectedSkillsStatus.configured).toBe(true);
		expect(connectedSkillsStatus.remoteHasConfig).toBe(false);
		expect(connectedSkillsStatus.remoteFiles).toEqual([]);
		expect(existsSync(join(skillsRepo, '.git'))).toBe(true);
		expect(connectedSkillsStatus.changes.some(file => file.path === '.gitignore' && file.status === 'New')).toBe(true);
		expect(connectedSkillsStatus.changes.some(file => file.path === slug + '/SKILL.md')).toBe(true);
		expect(runGit(['rev-parse', 'HEAD'], repoPath).trim()).toBe(rootHead);

		const rootStatus = await gitSyncService.switchScope(testUserId, 'root');
		expect(rootStatus.scope).toBe('root');
		expect(runGit(['rev-parse', 'HEAD'], repoPath).trim()).toBe(rootHead);
	});

	test('publishes only portable settings to an empty remote', async () => {
		setupRepoPaths();
		const remote = join(testRoot, 'portable.git');
		runGit(['init', '--bare', remote], testRoot);
		testUserId = 'git-sync-test-' + randomUUID();
		settingsQueries.set('user:' + testUserId + ':settings', JSON.stringify({ theme: 'dark', apiToken: 'excluded' }));

		await gitSyncService.configure(testUserId, pathToFileURL(remote).href, 'main');
		runGit(['config', 'user.name', 'Git Sync Test'], repoPath);
		runGit(['config', 'user.email', 'git-sync-test@example.invalid'], repoPath);
		await gitSyncService.publishThisDevice(testUserId);
		const result = await gitSyncService.commit(testUserId, 'publish portable settings', true);
		expect(result.status.hasUncommitted).toBe(false);
		const settings = runGit(['--git-dir', remote, 'show', 'main:settings.json'], testRoot);
		expect(JSON.parse(settings)).toEqual({ theme: 'dark' });

		const secondDevice = join(testRoot, 'second-device');
		runGit(['clone', '-b', 'main', remote, secondDevice], testRoot);
		runGit(['config', 'user.name', 'Second Git Sync Test'], secondDevice);
		runGit(['config', 'user.email', 'git-sync-second@example.invalid'], secondDevice);
		writeFileSync(join(secondDevice, 'settings.json'), JSON.stringify({ theme: 'light' }, null, 2) + '\n');
		runGit(['add', 'settings.json'], secondDevice);
		runGit(['commit', '-m', 'change portable theme'], secondDevice);
		runGit(['push', 'origin', 'main'], secondDevice);

		const refreshed = await gitSyncService.refresh(testUserId);
		expect(refreshed.behind).toBe(1);
		const pulled = await gitSyncService.pull(testUserId);
		expect(pulled.status.hasUncommitted).toBe(false);
		expect(pulled.backupDir).toBeTruthy();
		const saved = settingsQueries.get('user:' + testUserId + ':settings');
		expect(JSON.parse(saved?.value ?? '{}')).toEqual({ theme: 'light' });
	});
});

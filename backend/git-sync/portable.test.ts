import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getClopenDir } from '$backend/utils/paths';
import { readPortableSnapshot, replaceProfilesInDatabase, sanitizePortableSettings, syncPortableRuleFiles, writePortableFiles } from './portable';

let testDir = '';

afterEach(() => {
	if (testDir) rmSync(testDir, { recursive: true, force: true });
	testDir = '';
});

function makeRepo(): string {
	mkdirSync(getClopenDir(), { recursive: true });
	testDir = mkdtempSync(join(getClopenDir(), 'portable-sync-test-'));
	return join(testDir, 'repo');
}

describe('portable Git Sync files', () => {
	test('round-trips portable settings, profiles, and shared skills without unknown fields', () => {
		const repoDir = makeRepo();
		const exportResult = writePortableFiles(repoDir, {
			settings: { theme: 'dark', selectedModelId: 'model-x', pinnedModels: ['model-x'], apiToken: 'must not sync' } as never,
			profiles: [{ slug: 'reviewer', name: 'Reviewer', description: 'Review bundle', items: { skill: ['review'], subagent: ['reviewer'], mcp: [] } }],
			skillSettings: [{ slug: 'review', enabled: false, engines: ['claude'] }],
			skillFiles: new Map([['review/SKILL.md', Buffer.from('Review carefully.\n')]]),
			ruleFiles: new Map([['review.md', Buffer.from('Use careful reviews.\n')]])
		});

		const imported = readPortableSnapshot(repoDir);
		expect(imported.settings).toEqual({ theme: 'dark', selectedModelId: 'model-x', pinnedModels: ['model-x'] });
		expect(imported.profiles).toEqual([{ slug: 'reviewer', name: 'Reviewer', description: 'Review bundle', items: { skill: ['review'], subagent: ['reviewer'], mcp: [] } }]);
		expect(imported.skillSettings).toEqual([{ slug: 'review', enabled: false, engines: ['claude'] }]);
		expect(imported.skillFiles.get('review/SKILL.md')?.toString()).toBe('Review carefully.\n');
		expect(imported.ruleFiles.get('review.md')?.toString()).toBe('Use careful reviews.\n');
		expect(imported.rulesIncluded).toBe(true);
		expect(exportResult.filesWritten).toBe(6);
		expect(existsSync(join(repoDir, 'agents'))).toBe(false);
		expect(existsSync(join(repoDir, 'extras'))).toBe(false);
		expect(readFileSync(join(repoDir, 'settings.json'), 'utf8')).not.toContain('must not sync');
	});

	test('accepts shared skill assets above the previous 8 MiB file limit', () => {
		const repoDir = makeRepo();
		const asset = Buffer.alloc(9 * 1024 * 1024, 0x61);
		writePortableFiles(repoDir, {
			settings: {},
			profiles: [],
			skillSettings: [],
			skillFiles: new Map([['media/asset.bin', asset]])
		});

		const imported = readPortableSnapshot(repoDir);
		expect(imported.skillFiles.get('media/asset.bin')?.byteLength).toBe(asset.byteLength);
	});

	test('preserves local rules when importing a version 2 portable snapshot', () => {
		const repoDir = makeRepo();
		writePortableFiles(repoDir, { settings: {}, profiles: [], skillSettings: [], skillFiles: new Map(), ruleFiles: new Map([['old.md', Buffer.from('rules\n')]]) });
		writeFileSync(join(repoDir, 'clopen-sync.json'), '{"format":"clopen-portable-config","version":2}\n');
		const imported = readPortableSnapshot(repoDir);
		expect(imported.rulesIncluded).toBe(false);
		expect(imported.ruleFiles.size).toBe(0);
	});

	test('applies rules files and refuses to write through a linked rules root', () => {
		const rulesRoot = join(makeRepo(), 'rules-target');
		mkdirSync(rulesRoot, { recursive: true });
		writeFileSync(join(rulesRoot, 'old.md'), 'old rule\n');
		syncPortableRuleFiles(new Map([['team/review.md', Buffer.from('review rule\n')]]), rulesRoot);
		expect(existsSync(join(rulesRoot, 'old.md'))).toBe(false);
		expect(readFileSync(join(rulesRoot, 'team', 'review.md'), 'utf8')).toBe('review rule\n');

		const realRules = join(testDir, 'real-rules');
		const linkedRules = join(testDir, 'linked-rules');
		mkdirSync(realRules);
		symlinkSync(realRules, linkedRules, 'dir');
		expect(() => syncPortableRuleFiles(new Map(), linkedRules)).toThrow('regular directory');
	});

	test('ignores legacy agent and extras folders in portable configs', () => {
		const repoDir = makeRepo();
		writePortableFiles(repoDir, { settings: {}, profiles: [], skillSettings: [], skillFiles: new Map() });
		mkdirSync(join(repoDir, 'agents'));
		mkdirSync(join(repoDir, 'extras'));
		writeFileSync(join(repoDir, 'agents', 'reviewer.md'), 'Legacy agent file.\n');
		writeFileSync(join(repoDir, 'extras', 'catalog.json'), '{"color":"blue"}\n');
		const imported = readPortableSnapshot(repoDir);
		expect(Object.keys(imported)).not.toContain('agentsFiles');
		expect(Object.keys(imported)).not.toContain('extrasFiles');
	});

	test('drops path-like screenshot folders and clamps portable numeric preferences', () => {
		const settings = sanitizePortableSettings({
			theme: 'dark',
			fontSize: 999,
			notificationVolume: -1,
			previewScreenshot: { format: 'png', quality: 500, fullPage: true, deviceFrame: false, folder: '../outside' },
			credentials: { token: 'must not sync' }
		});

		expect(settings).toEqual({ theme: 'dark', fontSize: 20, notificationVolume: 0 });
	});

	test('rejects secret-like paths and profile traversal names', () => {
		const repoDir = makeRepo();
		expect(() => writePortableFiles(repoDir, {
			settings: {},
			profiles: [],
			skillSettings: [],
			skillFiles: new Map([['skill/.env', Buffer.from('token')]])
		})).toThrow('Unsafe portable file path');
	});

	test('rejects credential-like files and symlinks when reading a remote snapshot', () => {
		const repoDir = makeRepo();
		writePortableFiles(repoDir, { settings: {}, profiles: [], skillSettings: [], skillFiles: new Map() });
		const skillsDir = join(repoDir, 'skills');
		mkdirSync(skillsDir, { recursive: true });
		writeFileSync(join(skillsDir, '.env'), 'not read');
		expect(() => readPortableSnapshot(repoDir)).toThrow('credential-like path');
		rmSync(skillsDir, { recursive: true, force: true });
		mkdirSync(skillsDir, { recursive: true });
		const outside = join(testDir, 'outside');
		writeFileSync(outside, 'not followed');
		symlinkSync(outside, join(skillsDir, 'link'));
		expect(() => readPortableSnapshot(repoDir)).toThrow('symlinks');
	});

	test('ignores disabled Git metadata inside the skills tree', () => {
		const repoDir = makeRepo();
		writePortableFiles(repoDir, { settings: {}, profiles: [], skillSettings: [], skillFiles: new Map() });
		const gitMetadata = join(repoDir, 'skills', '.git.disabled');
		mkdirSync(gitMetadata, { recursive: true });
		writeFileSync(join(gitMetadata, 'FETCH_HEAD'), 'local Git metadata\n');

		const imported = readPortableSnapshot(repoDir);
		expect(imported.skillFiles.has('.git.disabled/FETCH_HEAD')).toBe(false);
	});

	test('updates profiles by slug and remaps local project and session refs', () => {
		const db = new Database(':memory:');
		try {
			db.exec(`
				CREATE TABLE profiles (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE, name TEXT, description TEXT, updated_at TEXT);
				CREATE TABLE profile_items (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER, artifact_type TEXT, ref TEXT);
				CREATE TABLE permission_sets (scope TEXT, profile_id INTEGER, engine TEXT);
				CREATE TABLE projects (id TEXT PRIMARY KEY, default_profile_id INTEGER);
				CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, profile_id INTEGER);
			`);
			const reviewer = Number(db.prepare('INSERT INTO profiles (slug, name, description) VALUES (?, ?, ?)').run('reviewer', 'Old reviewer', '').lastInsertRowid);
			const legacy = Number(db.prepare('INSERT INTO profiles (slug, name, description) VALUES (?, ?, ?)').run('legacy', 'Legacy', '').lastInsertRowid);
			db.prepare('INSERT INTO projects (id, default_profile_id) VALUES (?, ?)').run('project-a', reviewer);
			db.prepare('INSERT INTO chat_sessions (id, profile_id) VALUES (?, ?)').run('session-a', reviewer);
			db.prepare('INSERT INTO permission_sets (scope, profile_id, engine) VALUES (?, ?, ?)').run('profile', legacy, 'claude');

			const apply = db.transaction(() => replaceProfilesInDatabase(db, [
				{ slug: 'reviewer', name: 'Reviewer', description: 'Current', items: { skill: ['review'], subagent: [], mcp: [] } },
				{ slug: 'writer', name: 'Writer', description: '', items: { skill: [], subagent: [], mcp: [] } }
			]));
			apply();

			const updated = db.query('SELECT id, name FROM profiles WHERE slug = ?').get('reviewer') as { id: number; name: string };
			const writer = db.query('SELECT id FROM profiles WHERE slug = ?').get('writer') as { id: number };
			expect(updated).toEqual({ id: reviewer, name: 'Reviewer' });
			expect(writer.id).not.toBe(reviewer);
			expect(db.query('SELECT default_profile_id FROM projects WHERE id = ?').get('project-a')).toEqual({ default_profile_id: reviewer });
			expect(db.query('SELECT profile_id FROM chat_sessions WHERE id = ?').get('session-a')).toEqual({ profile_id: reviewer });
			expect(db.query('SELECT id FROM profiles WHERE slug = ?').get('legacy')).toBeNull();
			expect(db.query('SELECT scope FROM permission_sets WHERE profile_id = ?').get(legacy)).toBeNull();
			expect(db.query('SELECT ref FROM profile_items WHERE profile_id = ?').get(reviewer)).toEqual({ ref: 'review' });
		} finally {
			db.close();
		}
	});
});

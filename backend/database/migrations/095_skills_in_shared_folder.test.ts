/**
 * Moving skills to ~/.agents/skills.
 *
 * What must survive is everything the user had: each skill's instructions,
 * the display name and triggers only the database knew, its on/off state, and
 * any skill already in the shared folder under the same name. What may go is
 * only what Clopen itself copied — and only a copy whose files are exactly the
 * skill's own, after it is backed up.
 *
 * The database is in memory; the folders are the test run's stand-ins
 * (`getUserHomeDir()` points into ~/.clopen-test), and every slug is unique to
 * this run so nothing else there is touched.
 */

import { describe, expect, test, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { getClopenDir, getEngineUserConfigDir, getUserHomeDir } from '$backend/utils/paths';
import { getLegacySkillsDir, getSharedSkillsDir } from '$backend/skills/locations';
import { parseSkillMd } from '$backend/skills/spec';
import { up } from './095_skills_in_shared_folder';

const suffix = randomUUID().slice(0, 8);
const slug = (name: string) => `${name}-${suffix}`;
const backupsDir = join(getClopenDir(), 'backups');
const backupsBefore = new Set(existsSync(backupsDir) ? readdirSync(backupsDir) : []);
const touched: string[] = [];

function writeSkill(dir: string, name: string, body: string, extra = ''): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Old description\n${extra}---\n\n${body}\n`);
	touched.push(dir);
}

function freshDb(): Database {
	const db = new Database(':memory:');
	db.exec(`
		CREATE TABLE skills (
			id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'custom',
			marketplace_ref TEXT, version TEXT, license TEXT, is_enabled INTEGER NOT NULL DEFAULT 1,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			triggers TEXT NOT NULL DEFAULT 'auto', argument_hint TEXT, uses TEXT NOT NULL DEFAULT '[]'
		)
	`);
	return db;
}

function insert(db: Database, row: { slug: string; name: string; description: string; triggers?: string; enabled?: number; hint?: string | null; uses?: string[]; source?: string }) {
	db.prepare(
		`INSERT INTO skills (slug, name, description, source, is_enabled, triggers, argument_hint, uses) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
	).run(row.slug, row.name, row.description, row.source ?? 'custom', row.enabled ?? 1, row.triggers ?? 'auto', row.hint ?? null, JSON.stringify(row.uses ?? []));
}

function settings(db: Database, s: string) {
	return db.prepare(`SELECT * FROM skill_settings WHERE slug = ?`).get(s) as { is_enabled: number; location: string | null; source: string } | null;
}

afterAll(() => {
	for (const dir of touched) rmSync(dir, { recursive: true, force: true });
	if (existsSync(backupsDir)) {
		for (const name of readdirSync(backupsDir)) {
			if (!backupsBefore.has(name)) rmSync(join(backupsDir, name), { recursive: true, force: true });
		}
	}
});

describe('migration 095 — skills move to ~/.agents/skills', () => {
	const moved = slug('moved');
	const clash = slug('clash');
	const same = slug('same');
	const command = slug('command');
	const gone = slug('gone');
	const loose = slug('loose');
	const leftover = slug('leftover');
	const twinLeft = slug('twin-left');
	const users = slug('users');
	const legacy = getLegacySkillsDir();
	const shared = getSharedSkillsDir();
	const home = getUserHomeDir();
	const db = freshDb();

	writeSkill(join(legacy, moved), moved, 'Moved body.');
	writeSkill(join(legacy, clash), clash, 'Clopen version.');
	writeSkill(join(shared, clash), clash, 'Someone else’s version.');
	writeSkill(join(legacy, same), same, 'Same body.');
	writeSkill(join(shared, same), same, 'Same body.');
	writeSkill(join(legacy, command), command, 'Run $ARGUMENTS.', 'triggers: slash\n');
	// Copies earlier versions made: one identical (Clopen's), one edited (the user's now).
	writeSkill(join(home, '.qwen', 'skills', moved), moved, 'Moved body.');
	writeSkill(join(home, '.copilot', 'skills', moved), moved, 'Edited by hand.');
	// A stale copy in Clopen's own Claude dir: it would shadow the real skill.
	writeSkill(join(getEngineUserConfigDir('claude'), 'skills', moved), moved, 'An older body.');
	// A folder in the old store no row knew.
	writeSkill(join(legacy, loose), loose, 'Loose body.');
	// Leftovers of skills deleted in Clopen: one written by Clopen, one identical in both folders.
	writeSkill(join(home, '.copilot', 'skills', leftover), leftover, 'Old.', 'triggers: auto\n');
	writeSkill(join(home, '.copilot', 'skills', twinLeft), twinLeft, 'Twin.');
	writeSkill(join(home, '.qwen', 'skills', twinLeft), twinLeft, 'Twin.');
	// The user's own skill: no Clopen key, in one folder only.
	writeSkill(join(home, '.copilot', 'skills', users), users, 'Mine.');
	touched.push(join(shared, moved), join(shared, command), join(shared, loose));

	insert(db, { slug: moved, name: 'Moved Skill', description: 'Does the moving', enabled: 0, uses: [same] });
	insert(db, { slug: clash, name: clash, description: 'Clopen clash' });
	insert(db, { slug: same, name: 'Same', description: 'Old description' });
	insert(db, { slug: command, name: 'Command', description: 'A command', triggers: 'slash', hint: '[target]' });
	insert(db, { slug: gone, name: 'Gone', description: 'Its file is missing' });

	up(db as unknown as DatabaseConnection);

	test('a skill moves, carrying what only the database knew', () => {
		expect(existsSync(join(legacy, moved))).toBe(false);
		const parsed = parseSkillMd(readFileSync(join(shared, moved, 'SKILL.md'), 'utf8'));
		expect(parsed.body.trim()).toBe('Moved body.');
		expect(parsed.frontmatter.description).toBe('Does the moving');
		expect(parsed.frontmatter.metadata?.['display-name']).toBe('Moved Skill');
		expect(parsed.frontmatter.uses).toBe(same);
		expect(settings(db, moved)).toMatchObject({ is_enabled: 0, location: null, source: 'custom' });
	});

	test('a different skill of the same name already shared: both stay, Clopen’s keeps being used', () => {
		expect(readFileSync(join(shared, clash, 'SKILL.md'), 'utf8')).toContain('Someone else’s version.');
		expect(readFileSync(join(legacy, clash, 'SKILL.md'), 'utf8')).toContain('Clopen version.');
		expect(settings(db, clash)?.location).toBe('clopen');
	});

	test('the same skill already shared: the shared folder is kept and the duplicate goes', () => {
		expect(existsSync(join(legacy, same))).toBe(false);
		expect(readFileSync(join(shared, same, 'SKILL.md'), 'utf8')).toContain('Same body.');
		expect(settings(db, same)?.location).toBeNull();
	});

	test('a command stays a command for every tool reading the folder', () => {
		const dir = join(shared, command);
		const parsed = parseSkillMd(readFileSync(join(dir, 'SKILL.md'), 'utf8'));
		expect(parsed.frontmatter.triggers).toBe('slash');
		expect(parsed.frontmatter.argumentHint).toBe('[target]');
		expect(parsed.frontmatter.extra['disable-model-invocation']).toBe('true');
		expect(readFileSync(join(dir, 'agents', 'openai.yaml'), 'utf8')).toContain('allow_implicit_invocation: false');
	});

	test('in the user’s folders only an exact copy goes; in Clopen’s own, any copy; each backed up first', () => {
		expect(existsSync(join(home, '.qwen', 'skills', moved))).toBe(false);
		expect(readFileSync(join(home, '.copilot', 'skills', moved, 'SKILL.md'), 'utf8')).toContain('Edited by hand.');
		expect(existsSync(join(getEngineUserConfigDir('claude'), 'skills', moved))).toBe(false);
		const backup = readdirSync(backupsDir).find(name => !backupsBefore.has(name) && name.startsWith('skills-'));
		expect(backup).toBeTruthy();
		expect(existsSync(join(backupsDir, backup!, 'qwen', moved, 'SKILL.md'))).toBe(true);
		expect(existsSync(join(backupsDir, backup!, 'clopen-store', moved, 'SKILL.md'))).toBe(true);
		expect(readFileSync(join(backupsDir, backup!, 'claude-engine', moved, 'SKILL.md'), 'utf8')).toContain('An older body.');
	});

	test('a row whose file is gone keeps its settings and touches nothing', () => {
		expect(settings(db, gone)).toMatchObject({ is_enabled: 1, location: null });
		expect(existsSync(join(shared, gone))).toBe(false);
	});

	test('a folder the old table never knew moves too', () => {
		expect(existsSync(join(legacy, loose))).toBe(false);
		expect(readFileSync(join(shared, loose, 'SKILL.md'), 'utf8')).toContain('Loose body.');
	});

	test('leftovers of deleted skills go to the backup; the user’s own skill stays', () => {
		expect(existsSync(join(home, '.copilot', 'skills', leftover))).toBe(false);
		expect(existsSync(join(home, '.copilot', 'skills', twinLeft))).toBe(false);
		expect(existsSync(join(home, '.qwen', 'skills', twinLeft))).toBe(false);
		expect(readFileSync(join(home, '.copilot', 'skills', users, 'SKILL.md'), 'utf8')).toContain('Mine.');
		const backup = readdirSync(backupsDir).find(name => !backupsBefore.has(name) && name.startsWith('skills-'));
		expect(existsSync(join(backupsDir, backup!, 'leftover-copilot', leftover, 'SKILL.md'))).toBe(true);
		expect(existsSync(join(backupsDir, backup!, 'leftover-qwen', twinLeft, 'SKILL.md'))).toBe(true);
	});

	test('a run after the table is gone still cleans what is left, and keeps a clash in place', () => {
		const late = slug('late');
		writeSkill(join(legacy, late), late, 'Late body.');
		touched.push(join(shared, late));
		up(db as unknown as DatabaseConnection);
		expect(existsSync(join(shared, late, 'SKILL.md'))).toBe(true);
		expect(readFileSync(join(legacy, clash, 'SKILL.md'), 'utf8')).toContain('Clopen version.');
	});

	test('a skill another Clopen already moved is recognised as the same one', () => {
		const shared2 = slug('shared-twice');
		const second = freshDb();
		// Dev and prod share ~/.agents/skills: the first moved it and wrote its fields in.
		writeSkill(join(legacy, shared2), shared2, 'Same body.');
		insert(second, { slug: shared2, name: 'Shared Twice', description: 'Moved by the other one', triggers: 'slash' });
		up(second as unknown as DatabaseConnection);
		expect(existsSync(join(shared, shared2, 'SKILL.md'))).toBe(true);
		touched.push(join(shared, shared2));

		// The second Clopen still has the raw original and the same row.
		const third = freshDb();
		writeSkill(join(legacy, shared2), shared2, 'Same body.');
		insert(third, { slug: shared2, name: 'Shared Twice', description: 'Moved by the other one', triggers: 'slash' });
		up(third as unknown as DatabaseConnection);
		expect(existsSync(join(legacy, shared2))).toBe(false);
		expect(settings(third, shared2)?.location).toBeNull();
	});

	test('the old table is gone and a second run changes nothing', () => {
		expect(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'skills'`).get()).toBeNull();
		const before = readFileSync(join(shared, moved, 'SKILL.md'), 'utf8');
		up(db as unknown as DatabaseConnection);
		expect(readFileSync(join(shared, moved, 'SKILL.md'), 'utf8')).toBe(before);
		expect(settings(db, moved)?.is_enabled).toBe(0);
	});
});

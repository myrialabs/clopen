/**
 * Skills read in place: discovery across folders, the settings laid over them,
 * what Settings does to a file, and what each engine is handed.
 *
 * The folders are the test run's stand-ins (`getUserHomeDir()` points into
 * ~/.clopen-test) and every slug is unique to this run, so assertions look at
 * this run's skills only and cleanup removes only what it made.
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initializeDatabase } from '$backend/database';
import { skillSettingsQueries } from '$backend/database/queries';
import { getEngineUserConfigDir, getUserHomeDir } from '$backend/utils/paths';
import { skillCatalog, automaticSkills } from './catalog';
import { skillService } from './service';
import { getSharedSkillsDir } from './locations';
import { newSkillDir } from './store';
import { parseSkillMd } from './spec';
import {
	buildSkillsPromptContext,
	codexSkillOverrides,
	copilotSkillDirectories,
	piSkillPlan,
	qwenSkillSettings,
	syncSkills
} from './sync';

const suffix = randomUUID().slice(0, 8);
const name = (base: string) => `${base}-${suffix}`;
const home = getUserHomeDir();
const claudeDir = join(home, '.claude', 'skills');
const madeDirs: string[] = [];
const madeSlugs = new Set<string>();

function put(dir: string, slug: string, frontmatter = 'description: A skill\n', body = 'Do it.'): string {
	mkdirSync(join(dir, slug), { recursive: true });
	writeFileSync(join(dir, slug, 'SKILL.md'), `---\nname: ${slug}\n${frontmatter}---\n\n${body}\n`);
	madeDirs.push(join(dir, slug));
	madeSlugs.add(slug);
	return join(dir, slug);
}

function own<T extends { slug: string }>(list: T[]): T[] {
	return list.filter(item => madeSlugs.has(item.slug));
}

const shared = name('shared');
const elsewhere = name('elsewhere');
const twin = name('twin');
const command = name('command');
const off = name('off');
const codexOnly = name('codex-only');

beforeAll(async () => {
	await initializeDatabase();
	put(getSharedSkillsDir(), shared, 'description: Shared one\n');
	put(claudeDir, elsewhere, 'description: From Claude’s folder\nmetadata:\n  display-name: Elsewhere Skill\n');
	put(getSharedSkillsDir(), twin, 'description: Shared twin\n');
	put(claudeDir, twin, 'description: Claude twin\n');
	put(getSharedSkillsDir(), command, 'description: A command\ntriggers: slash\n');
	put(getSharedSkillsDir(), off, 'description: Switched off\n');
	put(getSharedSkillsDir(), codexOnly, 'description: Codex only\n');
	skillCatalog.invalidate();
	skillSettingsQueries.upsert(off, { enabled: false });
	skillSettingsQueries.upsert(codexOnly, { engines: ['codex'] });
	skillCatalog.invalidate();
});

afterAll(() => {
	for (const dir of madeDirs) rmSync(dir, { recursive: true, force: true });
	for (const slug of madeSlugs) {
		skillSettingsQueries.remove(slug);
		rmSync(join(getEngineUserConfigDir('claude'), 'skills', slug), { force: true });
	}
	skillCatalog.invalidate();
});

describe('catalog', () => {
	it('finds skills in every folder, on by default, named by their display name', () => {
		const found = own(skillCatalog.all());
		expect(found.map(s => s.slug).sort()).toEqual([shared, elsewhere, twin, command, off, codexOnly].sort());
		const fromClaude = found.find(s => s.slug === elsewhere)!;
		expect(fromClaude).toMatchObject({ location: 'claude', name: 'Elsewhere Skill', enabled: true, source: 'external' });
	});

	it('uses the shared copy of a name clash unless another copy is picked', () => {
		expect(skillCatalog.get(twin)).toMatchObject({ location: 'agents', description: 'Shared twin' });
		expect(skillCatalog.get(twin)!.copies.map(c => c.location)).toEqual(['agents', 'claude']);
		skillService.configure(twin, { location: 'claude' });
		expect(skillCatalog.get(twin)).toMatchObject({ location: 'claude', description: 'Claude twin' });
		skillService.configure(twin, { location: null });
		expect(skillCatalog.get(twin)!.location).toBe('agents');
	});

	it('gives an engine only what it may load on its own', () => {
		const forClaude = own(automaticSkills('claude')).map(s => s.slug);
		expect(forClaude).toContain(shared);
		expect(forClaude).toContain(elsewhere);
		expect(forClaude).not.toContain(command); // run by `/`, never by the model
		expect(forClaude).not.toContain(off);
		expect(forClaude).not.toContain(codexOnly);
		expect(own(automaticSkills('codex')).map(s => s.slug)).toContain(codexOnly);
	});
});

describe('delivery', () => {
	it('Codex: everything unwanted in ~/.agents/skills is switched off by path', () => {
		const offPaths = codexSkillOverrides().map(o => o.path);
		expect(offPaths).toContain(join(getSharedSkillsDir(), off, 'SKILL.md'));
		expect(offPaths).toContain(join(getSharedSkillsDir(), command, 'SKILL.md'));
		expect(offPaths).not.toContain(join(getSharedSkillsDir(), shared, 'SKILL.md'));
		expect(offPaths).not.toContain(join(getSharedSkillsDir(), codexOnly, 'SKILL.md'));
	});

	it('Codex: a wanted skill it can’t read itself goes in the prompt, a shared one doesn’t', () => {
		const prompt = buildSkillsPromptContext('codex');
		expect(prompt).toContain(join(claudeDir, elsewhere, 'SKILL.md'));
		expect(prompt).not.toContain(join(getSharedSkillsDir(), shared, 'SKILL.md'));
	});

	it('prompt-only engines get every wanted skill; native ones get none in the prompt', () => {
		const prompt = buildSkillsPromptContext('cline');
		expect(prompt).toContain(join(getSharedSkillsDir(), shared, 'SKILL.md'));
		expect(prompt).not.toContain(off);
		expect(buildSkillsPromptContext('claude')).toBe('');
		expect(buildSkillsPromptContext('copilot')).toBe('');
	});

	it('Copilot: one directory per wanted skill, read where it lives', () => {
		const dirs = copilotSkillDirectories();
		expect(dirs).toContain(join(claudeDir, elsewhere));
		expect(dirs).not.toContain(join(getSharedSkillsDir(), off));
	});

	it('Qwen: other folders are added by parent, and what isn’t wanted is hidden by name', () => {
		const { directories, disabled } = qwenSkillSettings();
		expect(directories).toContain(claudeDir);
		expect(disabled).toContain(off);
		expect(disabled).toContain(command);
		expect(disabled).not.toContain(shared);
	});

	it('Pi: only unwanted skills it found in ~/.agents/skills are dropped', () => {
		const plan = piSkillPlan();
		expect(plan.paths).toContain(join(claudeDir, elsewhere, 'SKILL.md'));
		expect(plan.paths).not.toContain(join(getSharedSkillsDir(), shared, 'SKILL.md'));
		expect(plan.keep(join(getSharedSkillsDir(), shared, 'SKILL.md'))).toBe(true);
		expect(plan.keep(join(getSharedSkillsDir(), off, 'SKILL.md'))).toBe(false);
		expect(plan.keep('/some/repo/.agents/skills/x/SKILL.md')).toBe(true);
	});

	it('Claude: a link per wanted skill, and a link to a switched-off one is removed', async () => {
		const target = join(getEngineUserConfigDir('claude'), 'skills');
		mkdirSync(target, { recursive: true });
		symlinkSync(join(getSharedSkillsDir(), off), join(target, off), 'dir');
		await syncSkills('claude');
		expect(lstatSync(join(target, shared)).isSymbolicLink()).toBe(true);
		expect(readlinkSync(join(target, shared))).toBe(join(getSharedSkillsDir(), shared));
		expect(existsSync(join(target, off))).toBe(false);
	});
});

describe('service', () => {
	it('creates a skill in ~/.agents/skills, keeping a command away from other tools’ models', async () => {
		const created = await skillService.create({ name: `Deploy ${suffix}`, description: 'Ship it', body: 'Deploy $1.', triggers: ['slash'], argumentHint: '[env]' });
		madeSlugs.add(created.slug);
		madeDirs.push(newSkillDir(created.slug));
		expect(created).toMatchObject({ location: 'agents', source: 'custom', name: `Deploy ${suffix}`, triggers: ['slash'] });
		const dir = newSkillDir(created.slug);
		const parsed = parseSkillMd(readFileSync(join(dir, 'SKILL.md'), 'utf8'));
		expect(parsed.frontmatter.extra['disable-model-invocation']).toBe('true');
		expect(readFileSync(join(dir, 'agents', 'openai.yaml'), 'utf8')).toContain('allow_implicit_invocation: false');

		// Made automatic: the markers go.
		await skillService.update(created.slug, { name: `Deploy ${suffix}`, description: 'Ship it', body: 'Deploy $1.', triggers: ['auto', 'slash'] });
		expect(parseSkillMd(readFileSync(join(dir, 'SKILL.md'), 'utf8')).frontmatter.extra['disable-model-invocation']).toBeUndefined();
		expect(existsSync(join(dir, 'agents', 'openai.yaml'))).toBe(false);
	});

	it('edits a skill where it lives and keeps keys the editor doesn’t show', async () => {
		const slug = name('kept');
		put(claudeDir, slug, 'description: Before\nallowed-tools: Read, Grep\ncompatibility: claude-code\n');
		skillCatalog.invalidate();
		await skillService.update(slug, { name: 'Kept', description: 'After', body: 'New body.' });
		const parsed = parseSkillMd(readFileSync(join(claudeDir, slug, 'SKILL.md'), 'utf8'));
		expect(parsed.frontmatter.description).toBe('After');
		expect(parsed.frontmatter.allowedTools).toBe('Read, Grep');
		expect(parsed.frontmatter.compatibility).toBe('claude-code');
		expect(parsed.body.trim()).toBe('New body.');
		expect(existsSync(newSkillDir(slug))).toBe(false);
	});

	it('deleting the copy in use hands over to the next one', async () => {
		const slug = name('pair');
		put(getSharedSkillsDir(), slug, 'description: Shared pair\n');
		put(claudeDir, slug, 'description: Claude pair\n');
		skillCatalog.invalidate();
		await skillService.remove(slug);
		expect(existsSync(join(getSharedSkillsDir(), slug))).toBe(false);
		expect(skillCatalog.get(slug)).toMatchObject({ location: 'claude', description: 'Claude pair' });
	});

	it('refuses an id another skill already has, wherever it lives', async () => {
		await expect(skillService.create({ slug: elsewhere, name: 'Clash', description: 'x', body: 'y' })).rejects.toThrow('already used');
	});
});

/**
 * The two ways a user picks skills that need the database: a `/slug` naming a
 * skill the repository carries, and the `uses:` a skill mentioned with `@`
 * pulls in.
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initializeDatabase } from '$backend/database';
import { skillSettingsQueries } from '$backend/database/queries';
import { expandSlashInvocation, requiredSkillsFor } from './invoke';
import { newSkillDir } from './store';
import { skillCatalog } from './catalog';

const suffix = randomUUID().slice(0, 8);
const deploy = `deploy-${suffix}`;
const review = `review-${suffix}`;
const lint = `lint-${suffix}`;
const created: string[] = [];
let root: string;

/** A skill folder in the (test run's) ~/.agents/skills — the folder is the skill. */
function makeSkill(slug: string, frontmatter: string, body: string): void {
	mkdirSync(newSkillDir(slug), { recursive: true });
	writeFileSync(join(newSkillDir(slug), 'SKILL.md'), `---\nname: ${slug}\n${frontmatter}---\n${body}\n`);
	created.push(slug);
}

beforeAll(async () => {
	await initializeDatabase();
	root = mkdtempSync(join(tmpdir(), 'clopen-skills-'));
	mkdirSync(join(root, '.agents', 'skills', deploy), { recursive: true });
	writeFileSync(join(root, '.agents', 'skills', deploy, 'SKILL.md'), `---\nname: ${deploy}\ndescription: Ship it\n---\nDeploy to $1.\n`);

	makeSkill(lint, 'description: Lint the code\n', 'Lint.');
	makeSkill(review, `description: Review a change\nuses: ${lint}\n`, 'Review.');
	skillCatalog.invalidate();
});

afterAll(() => {
	for (const slug of created) {
		rmSync(newSkillDir(slug), { recursive: true, force: true });
		skillSettingsQueries.remove(slug);
	}
	skillCatalog.invalidate();
	rmSync(root, { recursive: true, force: true });
});

describe('skills the user picks', () => {
	it('expand a `/slug` naming a skill the repository carries', async () => {
		const expanded = await expandSlashInvocation(`/${deploy} staging`, { projectRoot: root });
		expect(expanded?.slug).toBe(deploy);
		expect(expanded?.text).toContain('Deploy to staging.');
		expect(expanded?.text).toContain(`(Invoked as /${deploy}. Skill files: ${join(root, '.agents', 'skills', deploy)})`);
	});

	it('leave a `/slug` alone when no repository is named', async () => {
		expect(await expandSlashInvocation(`/${deploy} staging`, {})).toBeNull();
	});

	it('bring what a mentioned skill uses, once', () => {
		const block = requiredSkillsFor([review]);
		expect(block).toContain('# Required skills');
		expect(block).toContain(`Instructions: ${join(newSkillDir(lint), 'SKILL.md')}`);
		// Mentioned too: nothing more to add.
		expect(requiredSkillsFor([review, lint])).toBe('');
		expect(requiredSkillsFor([])).toBe('');
	});
});

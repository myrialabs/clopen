/**
 * Skills in the `@` picker: every one the chat may use — installed or carried
 * by the repository, whatever its triggers — and each mentioned by where its
 * instructions are rather than as a copy.
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initializeDatabase } from '$backend/database';
import { skillSettingsQueries } from '$backend/database/queries';
import { newSkillDir } from '$backend/skills/store';
import { skillCatalog } from '$backend/skills/catalog';
import { readContextHeader } from '$shared/utils/context-document';
import { artifactsSource } from './sources/artifacts';
import type { MentionContext } from './types';

const suffix = randomUUID().slice(0, 8);
const carried = `carried-${suffix}`;
const slashOnly = `slash-only-${suffix}`;
const slashOnlyMd = join(newSkillDir(slashOnly), 'SKILL.md');
let root: string;
let ctx: MentionContext;

beforeAll(async () => {
	await initializeDatabase();
	root = mkdtempSync(join(tmpdir(), 'clopen-mention-skills-'));
	mkdirSync(join(root, '.claude', 'skills', carried), { recursive: true });
	writeFileSync(join(root, '.claude', 'skills', carried, 'SKILL.md'), `---\nname: ${carried}\ndescription: From the repo\n---\nBody.\n`);
	mkdirSync(newSkillDir(slashOnly), { recursive: true });
	writeFileSync(slashOnlyMd, `---\nname: ${slashOnly}\ndescription: Typed as a command\ntriggers: slash\nmetadata:\n  display-name: Slash only ${suffix}\n---\nBody.\n`);
	skillCatalog.invalidate();
	ctx = { conn: null as never, projectId: 'p', projectPath: root, root, chatSessionId: null, profileId: null };
});

afterAll(() => {
	rmSync(newSkillDir(slashOnly), { recursive: true, force: true });
	skillSettingsQueries.remove(slashOnly);
	skillCatalog.invalidate();
	rmSync(root, { recursive: true, force: true });
});

describe('skill mentions', () => {
	it('list installed and repository skills, whatever their triggers', async () => {
		const rows = await artifactsSource.list(ctx, { category: 'skills', query: suffix, limit: 50 });
		expect(rows.map((row) => row.key).sort()).toEqual([`skill:global:${slashOnly}`, `skill:project:${carried}`]);
	});

	it('mention a skill by where its instructions are', async () => {
		const [installed] = (await artifactsSource.capture(ctx, 'skill', { scope: 'global', slug: slashOnly })).documents;
		expect(readContextHeader(installed.text)).toMatchObject({ kind: 'skill', path: slashOnlyMd });

		const [repository] = (await artifactsSource.capture(ctx, 'skill', { scope: 'project', slug: carried })).documents;
		expect(readContextHeader(repository.text)).toMatchObject({ kind: 'skill', path: `.claude/skills/${carried}/SKILL.md` });
	});

	it('refuse a skill the chat may not use', async () => {
		await expect(artifactsSource.capture(ctx, 'skill', { scope: 'global', slug: `missing-${suffix}` })).rejects.toThrow('not available');
	});
});

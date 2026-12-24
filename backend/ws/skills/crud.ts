/**
 * Skill CRUD Handlers
 *
 * Manage Agent Skills (Settings → Skills) — every skill on this machine, read
 * where it lives, covering both model-invoked skills (`auto`) and user-invoked
 * `/slash` prompts. Skills are addressed by slug (their folder name):
 *   - skills:list         — every skill found, with its settings
 *   - skills:get          — one skill plus its SKILL.md body (for the editor)
 *   - skills:create       — author a skill (written to ~/.agents/skills)
 *   - skills:update       — edit a skill where it lives
 *   - skills:configure    — on/off, engines, which copy to use
 *   - skills:parse-import — preview a pasted/uploaded SKILL.md before importing
 *   - skills:import       — persist a pasted/uploaded SKILL.md
 *   - skills:delete       — remove one copy of a skill from disk
 *   - skills:available    — slash-invocable skills for the chat "/" picker
 *
 * Changes take effect on the next chat stream.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { ws } from '$backend/utils/ws';
import { debug } from '$shared/utils/logger';
import { emitGitSyncChanged } from '$backend/git-sync/events';
import { skillService, syncSkillsAllEngines } from '$backend/skills';
import { resolveActiveProfileId, artifactFilter } from '$backend/profiles';
import type { SkillTrigger } from '$backend/database/queries';
import { requireProjectWorkspace } from '../access';
import { SKILL_SCHEMA, TRIGGER_SCHEMA, LOCATION_SCHEMA, ENGINE_SCHEMA } from './schema';

const FIELDS_SCHEMA = {
	name: t.String(),
	description: t.String(),
	body: t.String(),
	license: t.Optional(t.String()),
	triggers: t.Optional(t.Array(TRIGGER_SCHEMA)),
	argumentHint: t.Optional(t.Union([t.String(), t.Null()])),
	uses: t.Optional(t.Array(t.String()))
};

/** Editor fields, with `triggers` narrowed back to the service's union type. */
function toInput(data: {
	slug?: string;
	name: string;
	description: string;
	body: string;
	license?: string;
	triggers?: string[];
	argumentHint?: string | null;
	uses?: string[];
}) {
	return {
		slug: data.slug,
		name: data.name,
		description: data.description,
		body: data.body,
		license: data.license,
		triggers: data.triggers as SkillTrigger[] | undefined,
		argumentHint: data.argumentHint,
		uses: data.uses
	};
}

function assertFields(data: { name: string; description: string; body: string }): void {
	if (!data.name.trim()) throw new Error('A skill name is required');
	if (!data.description.trim()) throw new Error('A skill description is required');
	if (!data.body.trim()) throw new Error('Instructions are required');
}

export const skillCrudHandler = createRouter()
	.http('skills:list', {
		data: t.Object({}),
		response: t.Object({ skills: t.Array(SKILL_SCHEMA) })
	}, async () => {
		debug.log('path', 'skills:list');
		return { skills: skillService.list() };
	})
	.http('skills:get', {
		data: t.Object({ slug: t.String() }),
		response: t.Object({ skill: SKILL_SCHEMA, body: t.String() })
	}, async ({ data }) => {
		debug.log('path', `skills:get ${data.slug}`);
		const result = await skillService.get(data.slug);
		if (!result) throw new Error('Skill not found');
		return result;
	})
	.http('skills:create', {
		// `slug` is create-only — see SkillInputFields for why it can't be renamed.
		data: t.Object({ slug: t.Optional(t.String()), ...FIELDS_SCHEMA }),
		response: t.Object({ skill: SKILL_SCHEMA })
	}, async ({ data, conn }) => {
		debug.log('path', `skills:create ${data.name}`);
		assertFields(data);
		const skill = await skillService.create(toInput(data));
		await syncSkillsAllEngines();
		emitGitSyncChanged(ws.getUserId(conn));
		return { skill };
	})
	.http('skills:update', {
		data: t.Object({ slug: t.String(), ...FIELDS_SCHEMA }),
		response: t.Object({ skill: SKILL_SCHEMA })
	}, async ({ data, conn }) => {
		debug.log('path', `skills:update ${data.slug}`);
		assertFields(data);
		const skill = await skillService.update(data.slug, toInput(data));
		await syncSkillsAllEngines();
		emitGitSyncChanged(ws.getUserId(conn));
		return { skill };
	})
	.http('skills:configure', {
		data: t.Object({
			slug: t.String(),
			enabled: t.Optional(t.Boolean()),
			engines: t.Optional(t.Array(ENGINE_SCHEMA)),
			location: t.Optional(t.Union([LOCATION_SCHEMA, t.Null()]))
		}),
		response: t.Object({ skill: SKILL_SCHEMA })
	}, async ({ data, conn }) => {
		debug.log('path', `skills:configure ${data.slug}`);
		const { slug, ...settings } = data;
		const skill = skillService.configure(slug, settings);
		await syncSkillsAllEngines();
		emitGitSyncChanged(ws.getUserId(conn));
		return { skill };
	})
	.http('skills:parse-import', {
		// Preview a pasted/uploaded SKILL.md. Pure transform — nothing persisted.
		data: t.Object({ text: t.String() }),
		response: t.Object({
			name: t.String(),
			description: t.String(),
			license: t.Union([t.String(), t.Null()]),
			triggers: t.Array(TRIGGER_SCHEMA),
			argumentHint: t.Union([t.String(), t.Null()]),
			uses: t.Array(t.String()),
			body: t.String(),
			warnings: t.Array(t.String())
		})
	}, async ({ data }) => {
		debug.log('path', 'skills:parse-import');
		return skillService.parsePreview(data.text);
	})
	.http('skills:import', {
		data: t.Object({ text: t.String(), name: t.Optional(t.String()) }),
		response: t.Object({ skill: SKILL_SCHEMA })
	}, async ({ data, conn }) => {
		debug.log('path', 'skills:import');
		const skill = await skillService.import(data.text, data.name);
		await syncSkillsAllEngines();
		emitGitSyncChanged(ws.getUserId(conn));
		return { skill };
	})
	.http('skills:delete', {
		// Without `location`, the copy in use goes.
		data: t.Object({ slug: t.String(), location: t.Optional(LOCATION_SCHEMA) }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data, conn }) => {
		debug.log('path', `skills:delete ${data.slug}${data.location ? ` (${data.location})` : ''}`);
		await skillService.remove(data.slug, data.location);
		await syncSkillsAllEngines();
		emitGitSyncChanged(ws.getUserId(conn));
		return { success: true };
	})
	.http('skills:available', {
		// Slash-invocable skills for the chat "/" picker (display fields
		// only), narrowed by the session's active profile same as stream sync.
		data: t.Object({
			profileId: t.Optional(t.Union([t.Number(), t.Null()])),
			projectId: t.Optional(t.String())
		}),
		response: t.Object({
			skills: t.Array(t.Object({
				slug: t.String(),
				name: t.String(),
				description: t.String(),
				argumentHint: t.Union([t.String(), t.Null()]),
				scope: t.Union([t.Literal('global'), t.Literal('project')])
			}))
		})
	}, async ({ data, conn }) => {
		debug.log('path', 'skills:available');
		const activeProfileId = resolveActiveProfileId(data.profileId ?? null, data.projectId);
		const filter = artifactFilter(activeProfileId, 'skill');
		// The repository's own skills come from the workspace on screen (a worktree when one is open).
		const root = data.projectId ? requireProjectWorkspace(conn, data.projectId).root : null;
		return { skills: await skillService.available(filter, root) };
	});

/**
 * Skill service — what Settings → Skills does to skills.
 *
 * A skill is its folder (see `./locations.ts`); this service edits SKILL.md
 * files where they live and keeps Clopen's settings (on/off, engines, which
 * copy wins) in `skill_settings`. New skills go to `~/.agents/skills`.
 *
 * Since migration 079 a skill covers BOTH ways of invoking a reusable prompt:
 *   - `auto`  — the model reads the description and loads the skill when it fits;
 *   - `slash` — the user types `/<slug>` and Clopen expands the body into the
 *     prompt (see `./invoke.ts`). This is what the old Commands feature was.
 * The two are independent switches, so one skill can be both.
 */

import { existsSync } from 'node:fs';
import {
	skillSettingsQueries,
	stringifyTriggers,
	type SkillSource,
	type SkillTrigger
} from '$backend/database/queries';
import { uniqueSlug, ARTIFACT_ENGINES, type ArtifactEngine } from '$backend/artifacts';
import { scanProjectItems } from '$backend/artifacts/project';
import { debug } from '$shared/utils/logger';
import {
	parseSkillMd,
	serializeSkillMd,
	validateFrontmatter,
	slugifySkillName,
	applySkillFields,
	type ParsedSkill
} from './spec';
import {
	newSkillDir,
	readSkillFile,
	writeSkillMd,
	writeSkillResource,
	writeInvocationPolicy,
	deleteSkillFolder
} from './store';
import { skillCatalog, type SkillEntry } from './catalog';
import { skillLocation, displaySkillPath, type SkillLocationId } from './locations';
import { fetchMarketplaceSkill } from './marketplace';

export interface SkillCopyDTO {
	location: SkillLocationId;
	/** Who the folder belongs to, e.g. "~/.agents", "Claude Code". */
	label: string;
	/** Folder path with the home directory shown as `~`. */
	path: string;
}

/** A skill as surfaced to the Settings UI. */
export interface SkillDTO {
	slug: string;
	name: string;
	description: string;
	source: SkillSource;
	marketplaceRef: string | null;
	version: string | null;
	license: string | null;
	/** How the skill can be invoked — `auto` and/or `slash`. Never empty. */
	triggers: SkillTrigger[];
	/** Argument hint shown beside `/slug` in the chat picker. */
	argumentHint: string | null;
	/** Sibling slugs force-loaded whenever this skill runs. */
	uses: string[];
	enabled: boolean;
	/** Engines that load it automatically; empty means all of them. */
	engines: ArtifactEngine[];
	/** The copy in use. */
	location: SkillLocationId;
	locationLabel: string;
	path: string;
	/** Every copy on disk, the one in use first. */
	copies: SkillCopyDTO[];
	createdAt: string | null;
}

/** Editable fields shared by create / update. */
export interface SkillInputFields {
	/**
	 * Machine id, settable only at creation.
	 *
	 * It is the folder name on disk, the `/<slug>` a user types in chat, and what
	 * `uses:` lists and Profile bundles reference — so renaming it after the fact
	 * would break every one of those silently. Blank means "derive it from the
	 * name". {@link skillService.update} ignores this field entirely.
	 */
	slug?: string;
	name: string;
	description: string;
	body: string;
	license?: string | null;
	triggers?: SkillTrigger[];
	argumentHint?: string | null;
	uses?: string[];
}

/** Settings Clopen keeps on top of a skill. */
export interface SkillSettingsInput {
	enabled?: boolean;
	engines?: ArtifactEngine[];
	/** Which copy to use; null follows the location order. */
	location?: SkillLocationId | null;
}

/** A previewed skill parsed from pasted/imported SKILL.md text. */
export interface ParsedSkillPreview {
	name: string;
	description: string;
	license: string | null;
	triggers: SkillTrigger[];
	argumentHint: string | null;
	uses: string[];
	body: string;
	warnings: string[];
}

/** One slash-invocable skill as offered to the chat "/" picker. */
export interface AvailableSkill {
	slug: string;
	name: string;
	description: string;
	argumentHint: string | null;
	/** On this machine, or carried by the repository. */
	scope: 'global' | 'project';
}

function toDTO(entry: SkillEntry): SkillDTO {
	return {
		slug: entry.slug,
		name: entry.name,
		description: entry.description,
		source: entry.source,
		marketplaceRef: entry.marketplaceRef,
		version: entry.version,
		license: entry.license,
		triggers: entry.triggers,
		argumentHint: entry.argumentHint,
		uses: entry.uses,
		enabled: entry.enabled,
		engines: entry.engines,
		location: entry.location,
		locationLabel: skillLocation(entry.location).label,
		path: displaySkillPath(entry.dir),
		copies: entry.copies.map(copy => ({
			location: copy.location,
			label: skillLocation(copy.location).label,
			path: displaySkillPath(copy.dir)
		})),
		createdAt: entry.createdAt
	};
}

function requireSkill(slug: string): SkillEntry {
	const entry = skillCatalog.get(slug);
	if (!entry) throw new Error('Skill not found');
	return entry;
}

/** The DTO for a skill just written — the scan is dropped first so it sees the change. */
function freshDTO(slug: string): SkillDTO {
	skillCatalog.invalidate();
	return toDTO(requireSkill(slug));
}

function frontmatterTriggers(raw: string | undefined): SkillTrigger[] {
	const list = (raw ?? '').split(',').map(t => t.trim().toLowerCase()).filter((t): t is SkillTrigger => t === 'auto' || t === 'slash');
	return list.length ? Array.from(new Set(list)) : ['auto'];
}

function usesFromFrontmatter(raw: string | undefined): string[] {
	return (raw ?? '').split(',').map(u => u.trim()).filter(Boolean);
}

/** Throw a single combined error if frontmatter validation fails. */
function assertValid(skill: ParsedSkill, expectedName: string): void {
	const result = validateFrontmatter(skill.frontmatter, expectedName);
	if (!result.valid) throw new Error(result.errors.join(' '));
}

/** Taken by a skill anywhere, or by a folder in `~/.agents/skills` that isn't one. */
function slugTaken(slug: string): boolean {
	return !!skillCatalog.get(slug) || existsSync(newSkillDir(slug));
}

/** Derive a slug that doesn't collide with an existing skill. */
function nextSlug(base: string): string {
	return uniqueSlug(slugifySkillName(base), slugTaken);
}

/**
 * Resolve the slug for a new skill.
 *
 * A slug the user typed is normalised but never silently de-duplicated: they
 * asked for that exact id, so a clash is reported instead of quietly becoming
 * `<slug>-2`. A derived slug keeps the auto-suffix behaviour, because there
 * the user expressed no preference.
 */
function resolveNewSlug(input: SkillInputFields): string {
	const requested = input.slug?.trim();
	if (!requested) return nextSlug(input.name);
	const slug = slugifySkillName(requested);
	if (slugTaken(slug)) {
		throw new Error(`The id "${slug}" is already used by another skill. Pick a different one.`);
	}
	return slug;
}

/** Write a skill document into `dir`, with the command-only markers matching its triggers. */
async function writeSkill(dir: string, skill: ParsedSkill): Promise<void> {
	await writeSkillMd(dir, serializeSkillMd(skill));
	const triggers = frontmatterTriggers(skill.frontmatter.triggers);
	writeInvocationPolicy(dir, !triggers.includes('auto'));
	skillCatalog.invalidate();
}

/** Write a brand-new skill to `~/.agents/skills` and record how Clopen got it. */
async function createSkill(
	slug: string,
	skill: ParsedSkill,
	provenance: { source: Exclude<SkillSource, 'external'>; marketplaceRef?: string | null; version?: string | null }
): Promise<string> {
	const dir = newSkillDir(slug);
	await writeSkill(dir, skill);
	// A leftover row of an earlier skill with this slug must not carry its
	// settings over to this one.
	skillSettingsQueries.remove(slug);
	skillSettingsQueries.upsert(slug, {
		source: provenance.source,
		marketplaceRef: provenance.marketplaceRef ?? null,
		version: provenance.version ?? null
	});
	return dir;
}

function normaliseEngines(engines: string[]): ArtifactEngine[] {
	return engines.filter((e): e is ArtifactEngine => (ARTIFACT_ENGINES as readonly string[]).includes(e));
}

export const skillService = {
	list(): SkillDTO[] {
		return skillCatalog.all().map(toDTO);
	},

	/**
	 * Minimal list of slash-invocable skills for the chat "/" picker. It exposes
	 * only display fields — no bodies, no source/disk metadata.
	 *
	 * `profileFilter` mirrors the stream-time semantics: when an active profile
	 * references ≥1 skill, the picker shows exactly that set (even if a referenced
	 * skill is switched off) instead of the enabled set. `projectRoot` adds the
	 * repository's own skills, which have no triggers and are always invocable
	 * (see `expandSlashInvocation`).
	 */
	async available(profileFilter?: Set<string> | null, projectRoot?: string | null): Promise<AvailableSkill[]> {
		const entries = profileFilter
			? skillCatalog.all().filter(entry => profileFilter.has(entry.slug))
			: skillCatalog.all().filter(entry => entry.enabled);
		const global = entries
			.filter(entry => entry.triggers.includes('slash'))
			.map((entry): AvailableSkill => ({
				slug: entry.slug,
				name: entry.name,
				description: entry.description,
				argumentHint: entry.argumentHint,
				scope: 'global'
			}));
		if (!projectRoot) return global;
		const taken = new Set(global.map(skill => skill.slug));
		const project = (await scanProjectItems(projectRoot, 'skill').catch(() => []))
			.filter(item => !item.shadowedBy && !taken.has(item.slug))
			.map((item): AvailableSkill => ({ slug: item.slug, name: item.name, description: item.description, argumentHint: null, scope: 'project' }));
		return [...global, ...project];
	},

	async get(slug: string): Promise<{ skill: SkillDTO; body: string } | null> {
		const entry = skillCatalog.get(slug);
		if (!entry) return null;
		const raw = await readSkillFile(entry.skillMd);
		let body = '';
		if (raw) {
			try {
				body = parseSkillMd(raw).body;
			} catch {
				body = raw;
			}
		}
		return { skill: toDTO(entry), body };
	},

	/** Create a skill from in-app editor fields, in `~/.agents/skills`. */
	async create(input: SkillInputFields): Promise<SkillDTO> {
		if (!input.name.trim()) throw new Error('A skill name is required');
		// The body IS the skill — an empty one loads nothing and runs nothing.
		if (!input.body.trim()) throw new Error('Instructions are required');
		const slug = resolveNewSlug(input);
		const triggers = stringifyTriggers(input.triggers);
		const skill: ParsedSkill = {
			frontmatter: applySkillFields({ name: slug, description: '', extra: {} }, {
				slug,
				displayName: input.name,
				description: input.description,
				license: input.license,
				triggers,
				argumentHint: input.argumentHint,
				uses: input.uses
			}),
			body: input.body
		};
		assertValid(skill, slug);
		await createSkill(slug, skill, { source: 'custom' });
		debug.log('skills', `📦 Created skill: ${slug} (${triggers})`);
		return freshDTO(slug);
	},

	/**
	 * Edit a skill where it lives. Keys the editor doesn't show are kept, since
	 * the file may belong to another tool that reads them.
	 */
	async update(slug: string, input: SkillInputFields): Promise<SkillDTO> {
		const entry = requireSkill(slug);
		if (!input.body.trim()) throw new Error('Instructions are required');
		const raw = await readSkillFile(entry.skillMd);
		let current: ParsedSkill = { frontmatter: { name: slug, description: '', extra: {} }, body: '' };
		if (raw) {
			try {
				current = parseSkillMd(raw);
			} catch {
				// No frontmatter yet: the editor fields become it.
			}
		}
		// The slug is frozen: it is the folder, the `/<slug>` typed in chat, and
		// what `uses:` lists and Profiles reference. `input.slug` is ignored.
		const skill: ParsedSkill = {
			frontmatter: applySkillFields(current.frontmatter, {
				slug,
				displayName: input.name,
				description: input.description,
				license: input.license,
				triggers: stringifyTriggers(input.triggers),
				argumentHint: input.argumentHint,
				uses: input.uses
			}),
			body: input.body
		};
		assertValid(skill, slug);
		await writeSkill(entry.dir, skill);
		debug.log('skills', `🔧 Updated skill: ${slug} (${entry.dir})`);
		return freshDTO(slug);
	},

	/** On/off, engines, and which copy to use. */
	configure(slug: string, settings: SkillSettingsInput): SkillDTO {
		const entry = requireSkill(slug);
		if (settings.location && !entry.copies.some(copy => copy.location === settings.location)) {
			throw new Error('There is no copy of this skill there');
		}
		skillSettingsQueries.upsert(slug, {
			enabled: settings.enabled,
			engines: settings.engines ? normaliseEngines(settings.engines) : undefined,
			location: settings.location
		});
		debug.log('skills', `⚙️ Configured skill: ${slug}`);
		return freshDTO(slug);
	},

	/**
	 * Parse pasted/uploaded SKILL.md text into a reviewable preview. Nothing is
	 * persisted — the UI shows the result, then calls `import` to commit it.
	 *
	 * A pasted document with no `name` but an `argument-hint` is almost certainly
	 * a pre-merge Clopen/Claude command file, so it previews as a slash skill.
	 */
	parsePreview(raw: string): ParsedSkillPreview {
		const parsed = parseSkillMd(raw);
		const warnings: string[] = [];
		const triggers = parsed.frontmatter.triggers
			? frontmatterTriggers(parsed.frontmatter.triggers)
			: parsed.frontmatter.argumentHint
				? (['slash'] as SkillTrigger[])
				: (['auto'] as SkillTrigger[]);
		const result = validateFrontmatter(parsed.frontmatter, undefined);
		if (!result.valid) warnings.push(...result.errors);
		return {
			name: parsed.frontmatter.name,
			description: parsed.frontmatter.description,
			license: parsed.frontmatter.license ?? null,
			triggers,
			argumentHint: parsed.frontmatter.argumentHint ?? null,
			uses: usesFromFrontmatter(parsed.frontmatter.uses),
			body: parsed.body,
			warnings
		};
	},

	/**
	 * Persist a skill from pasted/uploaded SKILL.md text. Accepts both a real
	 * SKILL.md and a bare command document (frontmatter with only
	 * `description`/`argument-hint`, no `name`) — the latter is what users paste
	 * from a `.claude/commands/*.md`.
	 */
	async import(raw: string, nameHint?: string): Promise<SkillDTO> {
		const preview = this.parsePreview(raw);
		const parsed = parseSkillMd(raw);
		const displayName = (nameHint?.trim() || preview.name || preview.description || 'Imported skill').trim();
		const slug = nextSlug(preview.name || displayName);
		parsed.frontmatter = applySkillFields(parsed.frontmatter, {
			slug,
			displayName,
			// The spec requires a description and the "/" picker shows it; fall back
			// to the display name rather than rejecting a valid command paste.
			description: parsed.frontmatter.description.trim() || displayName,
			triggers: stringifyTriggers(preview.triggers),
			argumentHint: preview.argumentHint,
			uses: preview.uses
		});
		assertValid(parsed, slug);
		await createSkill(slug, parsed, { source: 'imported' });
		debug.log('skills', `📥 Imported skill: ${slug}`);
		return freshDTO(slug);
	},

	/**
	 * Fetch and parse a marketplace skill for review before install — nothing is
	 * persisted. Powers the install modal's prefilled detail form.
	 */
	async previewInstall(ref: string): Promise<{ name: string; description: string; license: string | null; body: string }> {
		const fetched = await fetchMarketplaceSkill(ref);
		const parsed = parseSkillMd(fetched.skillMd);
		return {
			name: parsed.frontmatter.name || ref.split(/[:/]/).pop() || 'Skill',
			description: parsed.frontmatter.description,
			license: parsed.frontmatter.license ?? null,
			body: parsed.body
		};
	},

	/**
	 * Install a skill from the marketplace: download its SKILL.md (+ any bundled
	 * resources), validate against the spec, and write it to `~/.agents/skills`
	 * under a de-duped slug. Optional `override` fields (from the install modal)
	 * replace the fetched name/description/license/body.
	 */
	async install(ref: string, override?: { name?: string; description?: string; license?: string | null; body?: string }): Promise<SkillDTO> {
		const fetched = await fetchMarketplaceSkill(ref);
		const parsed = parseSkillMd(fetched.skillMd);
		if (override?.body !== undefined) parsed.body = override.body;
		const displayName = override?.name?.trim() || parsed.frontmatter.name || ref.split(/[:/]/).pop() || 'Skill';
		const slug = nextSlug(parsed.frontmatter.name || displayName);
		parsed.frontmatter = applySkillFields(parsed.frontmatter, {
			slug,
			displayName,
			description: override?.description !== undefined ? override.description : parsed.frontmatter.description,
			license: override?.license !== undefined ? override.license : undefined,
			triggers: stringifyTriggers(frontmatterTriggers(parsed.frontmatter.triggers)),
			argumentHint: parsed.frontmatter.argumentHint,
			uses: usesFromFrontmatter(parsed.frontmatter.uses)
		});
		assertValid(parsed, slug);
		const dir = await createSkill(slug, parsed, {
			source: 'marketplace',
			marketplaceRef: ref,
			version: parsed.frontmatter.metadata?.version ?? null
		});
		for (const resource of fetched.resources) {
			await writeSkillResource(dir, resource.path, resource.content);
		}
		debug.log('skills', `📥 Installed marketplace skill: ${slug} (${ref})`);
		return freshDTO(slug);
	},

	/**
	 * Delete one copy of a skill — the one in use unless `location` names
	 * another. When it was the last copy the skill's settings go too; otherwise
	 * the next copy takes over.
	 */
	async remove(slug: string, location?: SkillLocationId): Promise<void> {
		const entry = requireSkill(slug);
		const copy = location ? entry.copies.find(c => c.location === location) : entry.copies[0];
		if (!copy) throw new Error('There is no copy of this skill there');
		await deleteSkillFolder(copy.dir);
		skillCatalog.invalidate();
		const remaining = entry.copies.filter(c => c !== copy);
		if (remaining.length === 0) skillSettingsQueries.remove(slug);
		else if (entry.pinnedLocation === copy.location) skillSettingsQueries.upsert(slug, { location: null });
		skillCatalog.invalidate();
		debug.log('skills', `🗑️ Deleted skill: ${slug} (${copy.dir})`);
	}
};

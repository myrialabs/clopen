/**
 * The skill catalog — every skill on this machine, read where it lives, with
 * Clopen's settings laid over it.
 *
 * Discovery walks the locations of `./locations.ts` in order; each folder that
 * holds a `SKILL.md` is a copy of the skill named by the folder. When several
 * locations carry the same slug, one copy is in use — the one the user picked,
 * else the first in location order — and the rest are listed under it so the
 * UI can offer them.
 *
 * Synchronous on purpose: the chat composer, mentions, profiles and every
 * engine adapter ask "which skills apply" on hot paths, and a handful of small
 * directory reads is cheaper than threading a promise through all of them. The
 * result is cached briefly and dropped on every change Clopen makes.
 */

import { join } from 'path';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import {
	skillSettingsQueries,
	parseTriggers,
	parseStringList,
	type SkillSettingsRow,
	type SkillSource,
	type SkillTrigger
} from '$backend/database/queries';
import { parseDoc } from '$backend/artifacts/frontmatter';
import { ARTIFACT_ENGINES, type ArtifactEngine } from '$backend/artifacts/types';
import { artifactFilter } from '$backend/profiles';
import { parseSkillMd, displayNameOf } from './spec';
import { skillLocations, isSkillLocationId, type SkillLocationId } from './locations';

/** One folder carrying a skill. */
export interface SkillCopy {
	location: SkillLocationId;
	/** Absolute skill folder (a link is kept as the link). */
	dir: string;
	skillMd: string;
}

export interface SkillEntry {
	slug: string;
	name: string;
	description: string;
	license: string | null;
	triggers: SkillTrigger[];
	argumentHint: string | null;
	uses: string[];
	/** The copy in use. */
	location: SkillLocationId;
	dir: string;
	skillMd: string;
	/** Every copy, the one in use first. */
	copies: SkillCopy[];
	enabled: boolean;
	/** Engines that load it automatically; empty means all of them. */
	engines: ArtifactEngine[];
	/** The copy the user picked, when they picked one. */
	pinnedLocation: SkillLocationId | null;
	source: SkillSource;
	marketplaceRef: string | null;
	version: string | null;
	createdAt: string | null;
}

/** SKILL.md files larger than this are not read as skills. */
const MAX_SKILL_MD_BYTES = 512 * 1024;
const CACHE_MS = 2000;

let cache: { at: number; entries: SkillEntry[] } | null = null;

interface Parsed {
	name: string;
	description: string;
	license: string | null;
	triggers: SkillTrigger[];
	argumentHint: string | null;
	uses: string[];
	version: string | null;
}

function readFrontmatter(skillMd: string, slug: string): Parsed | null {
	let raw: string;
	try {
		if (statSync(skillMd).size > MAX_SKILL_MD_BYTES) return null;
		raw = readFileSync(skillMd, 'utf8');
	} catch {
		return null;
	}
	try {
		const { frontmatter } = parseSkillMd(raw);
		return {
			name: displayNameOf(frontmatter, slug),
			description: frontmatter.description,
			license: frontmatter.license ?? null,
			triggers: parseTriggers(frontmatter.triggers),
			argumentHint: frontmatter.argumentHint ?? null,
			uses: (frontmatter.uses ?? '').split(',').map(u => u.trim()).filter(Boolean),
			version: frontmatter.metadata?.version ?? null
		};
	} catch {
		// No frontmatter fence: still a skill, named by its folder.
		const { frontmatter } = parseDoc(raw);
		return {
			name: frontmatter.name || slug,
			description: frontmatter.description || '',
			license: null,
			triggers: ['auto'],
			argumentHint: null,
			uses: [],
			version: null
		};
	}
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** Every skill folder on disk, in location order. */
function scanCopies(): Map<string, SkillCopy[]> {
	const bySlug = new Map<string, SkillCopy[]>();
	for (const location of skillLocations()) {
		for (const root of location.dirs) {
			let names: string[];
			try {
				names = readdirSync(root);
			} catch {
				continue;
			}
			for (const name of names.sort()) {
				// `.system` (Codex's bundled skills), `.trash` and the like are not the user's.
				if (name.startsWith('.')) continue;
				const dir = join(root, name);
				const skillMd = join(dir, 'SKILL.md');
				if (!isDirectory(dir) || !existsSync(skillMd)) continue;
				const copies = bySlug.get(name) ?? [];
				if (copies.some(copy => copy.dir === dir)) continue;
				copies.push({ location: location.id, dir, skillMd });
				bySlug.set(name, copies);
			}
		}
	}
	return bySlug;
}

function parseEngines(raw: string): ArtifactEngine[] {
	return parseStringList(raw).filter((e): e is ArtifactEngine => (ARTIFACT_ENGINES as readonly string[]).includes(e));
}

function build(): SkillEntry[] {
	const settings = new Map<string, SkillSettingsRow>(skillSettingsQueries.getAll().map(row => [row.slug, row]));
	const entries: SkillEntry[] = [];
	for (const [slug, found] of scanCopies()) {
		const row = settings.get(slug);
		const pinned = row?.location && isSkillLocationId(row.location) ? row.location : null;
		const chosen = found.find(copy => copy.location === pinned) ?? found[0];
		const meta = readFrontmatter(chosen.skillMd, slug);
		if (!meta) continue;
		entries.push({
			slug,
			...meta,
			version: row?.version ?? meta.version,
			location: chosen.location,
			dir: chosen.dir,
			skillMd: chosen.skillMd,
			copies: [chosen, ...found.filter(copy => copy !== chosen)],
			enabled: row ? row.is_enabled === 1 : true,
			engines: row ? parseEngines(row.engines) : [],
			pinnedLocation: pinned,
			source: row?.source ?? 'external',
			marketplaceRef: row?.marketplace_ref ?? null,
			createdAt: row?.created_at ?? null
		});
	}
	return entries.sort((a, b) => a.name.localeCompare(b.name));
}

export const skillCatalog = {
	/** Every skill found on disk. */
	all(): SkillEntry[] {
		if (!cache || Date.now() - cache.at > CACHE_MS) cache = { at: Date.now(), entries: build() };
		return cache.entries;
	},

	get(slug: string): SkillEntry | null {
		return this.all().find(entry => entry.slug === slug) ?? null;
	},

	/** Forget the cached scan — call after anything that changes a skill or its settings. */
	invalidate(): void {
		cache = null;
	}
};

/**
 * The skills a stream may use: exactly the active Profile's set when it names
 * any skill (even one switched off — the profile is the source of truth then),
 * otherwise every skill that is on.
 */
export function usableSkills(profileId?: number | null): SkillEntry[] {
	const filter = artifactFilter(profileId ?? undefined, 'skill');
	const all = skillCatalog.all();
	return filter ? all.filter(entry => filter.has(entry.slug)) : all.filter(entry => entry.enabled);
}

/**
 * What an engine is given to load ON ITS OWN: the usable skills the model may
 * pick by description (`auto`), on the engines the skill is allowed on.
 *
 * A command-only skill is never in this set. It runs when the user types
 * `/slug`, and Clopen expands that itself (`./invoke.ts`), so an engine that
 * knew about it could only run it uninvited.
 */
export function automaticSkills(engine: ArtifactEngine, profileId?: number | null): SkillEntry[] {
	return usableSkills(profileId).filter(entry =>
		entry.triggers.includes('auto') && (entry.engines.length === 0 || entry.engines.includes(engine))
	);
}

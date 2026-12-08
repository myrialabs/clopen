/**
 * Skill settings queries.
 *
 * A skill itself is a folder on disk (`backend/skills/locations.ts`) and its
 * SKILL.md frontmatter is the only record of its name, description, triggers,
 * argument hint and `uses`. This table holds just what Clopen adds on top,
 * keyed by slug (the folder name):
 *   - `is_enabled`     : the on/off switch. A skill with no row is on.
 *   - `engines`        : JSON array of engines that load it automatically;
 *                        `[]` means all of them.
 *   - `location`       : which copy to use when several folders carry the
 *                        slug; null follows the location order.
 *   - `source`         : how Clopen got it — 'custom', 'imported' or
 *                        'marketplace'. Skills Clopen found on disk have no row
 *                        until they are configured, and read as 'external'.
 *   - `marketplace_ref`/`version` : provenance of a marketplace install.
 *
 * Migration 095 created it from the old `skills` table.
 */

import { getDatabase } from '../index';

export type SkillSource = 'custom' | 'imported' | 'marketplace' | 'external';

/** How a skill can be invoked. */
export type SkillTrigger = 'auto' | 'slash';

export const SKILL_TRIGGERS: SkillTrigger[] = ['auto', 'slash'];

export interface SkillSettingsRow {
	slug: string;
	is_enabled: number;
	/** JSON array of engine ids; `[]` = every engine. */
	engines: string;
	location: string | null;
	source: SkillSource;
	marketplace_ref: string | null;
	version: string | null;
	created_at: string;
}

export interface SkillSettingsPatch {
	enabled?: boolean;
	engines?: string[];
	location?: string | null;
	source?: SkillSource;
	marketplaceRef?: string | null;
	version?: string | null;
}

/** Parse a comma list into triggers, tolerating blanks/unknown values. */
export function parseTriggers(raw: string | null | undefined): SkillTrigger[] {
	const list = (raw ?? '')
		.split(',')
		.map(t => t.trim().toLowerCase())
		.filter((t): t is SkillTrigger => SKILL_TRIGGERS.includes(t as SkillTrigger));
	// A skill with no recognised trigger would be invocable by nobody — fall back
	// to the default every skill outside Clopen has.
	return list.length > 0 ? Array.from(new Set(list)) : ['auto'];
}

/** Serialize triggers back to a comma list (canonical order). */
export function stringifyTriggers(triggers: SkillTrigger[] | undefined): string {
	const set = new Set(triggers ?? []);
	const ordered = SKILL_TRIGGERS.filter(t => set.has(t));
	return (ordered.length > 0 ? ordered : ['auto']).join(',');
}

/** Parse a stored JSON string array, tolerating null/blank/corrupt values. */
export function parseStringList(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return Array.from(new Set(parsed.filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim())));
	} catch {
		return [];
	}
}

export function stringifyStringList(list: string[] | undefined): string {
	return JSON.stringify(Array.from(new Set((list ?? []).map(v => v.trim()).filter(Boolean))));
}

export const skillSettingsQueries = {
	getAll(): SkillSettingsRow[] {
		return getDatabase().prepare(`SELECT * FROM skill_settings ORDER BY created_at ASC`).all() as SkillSettingsRow[];
	},

	get(slug: string): SkillSettingsRow | null {
		return getDatabase().prepare(`SELECT * FROM skill_settings WHERE slug = ?`).get(slug) as SkillSettingsRow | null;
	},

	/** Create the row with defaults when missing, then apply the fields the patch carries. */
	upsert(slug: string, patch: SkillSettingsPatch): SkillSettingsRow {
		const db = getDatabase();
		db.prepare(`INSERT OR IGNORE INTO skill_settings (slug) VALUES (?)`).run(slug);
		const sets: string[] = [];
		const values: (string | number | null)[] = [];
		if (patch.enabled !== undefined) { sets.push('is_enabled = ?'); values.push(patch.enabled ? 1 : 0); }
		if (patch.engines !== undefined) { sets.push('engines = ?'); values.push(stringifyStringList(patch.engines)); }
		if (patch.location !== undefined) { sets.push('location = ?'); values.push(patch.location); }
		if (patch.source !== undefined) { sets.push('source = ?'); values.push(patch.source); }
		if (patch.marketplaceRef !== undefined) { sets.push('marketplace_ref = ?'); values.push(patch.marketplaceRef); }
		if (patch.version !== undefined) { sets.push('version = ?'); values.push(patch.version); }
		if (sets.length > 0) {
			db.prepare(`UPDATE skill_settings SET ${sets.join(', ')} WHERE slug = ?`).run(...values, slug);
		}
		return this.get(slug)!;
	},

	remove(slug: string): void {
		getDatabase().prepare(`DELETE FROM skill_settings WHERE slug = ?`).run(slug);
	}
};

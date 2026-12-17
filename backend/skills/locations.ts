/**
 * Where skills live on this machine — the single table every part of Skills
 * reads: discovery (`./catalog.ts`), the per-engine delivery (`./sync.ts`),
 * the migration that moved Clopen's own store, and the attachment guard that
 * decides which files a mentioned skill may point at.
 *
 * A skill is a folder with a `SKILL.md`, and the folder on disk is the only
 * copy of it. Clopen does not keep its own: it reads every location below in
 * place and remembers just the settings on top (on/off, engines, which copy
 * wins a name clash) in the `skill_settings` table.
 *
 * `~/.agents/skills` is first and is where Clopen writes. It is the folder the
 * open Agent Skills tooling shares across tools — Codex, Qwen, OpenCode, Pi and
 * Copilot read it outside Clopen too — so a skill made in Clopen is a skill
 * for every CLI on the machine. The rest are each tool's own folder, read so
 * that a skill the user already has anywhere shows up and reaches every engine.
 *
 * Order is precedence: when two folders carry the same slug, the earlier one
 * is used unless the user picked the other copy.
 */

import { join } from 'path';
import { getClopenDir, getUserHomeDir } from '$backend/utils/paths';

export type SkillLocationId =
	| 'agents'
	| 'clopen'
	| 'claude'
	| 'codex'
	| 'opencode'
	| 'copilot'
	| 'qwen'
	| 'pi'
	| 'grok-build';

export interface SkillLocation {
	id: SkillLocationId;
	/** Who the folder belongs to, as the UI names it. */
	label: string;
	/** Absolute folder paths, in the order they are read. */
	dirs: string[];
}

export const SKILL_LOCATION_IDS: readonly SkillLocationId[] = [
	'agents', 'clopen', 'claude', 'codex', 'opencode', 'copilot', 'qwen', 'pi', 'grok-build'
];

/** `~/.agents/skills` — shared by every tool, and where Clopen writes. */
export function getSharedSkillsDir(): string {
	return join(getUserHomeDir(), '.agents', 'skills');
}

/**
 * Clopen's own store before skills moved to `~/.agents/skills`. Kept as a
 * location so a skill the migration could not move — a different skill of the
 * same name was already shared — is still found and still works.
 */
export function getLegacySkillsDir(): string {
	return join(getClopenDir(), 'skills');
}

export function skillLocations(): SkillLocation[] {
	const home = getUserHomeDir();
	return [
		{ id: 'agents', label: '~/.agents', dirs: [getSharedSkillsDir()] },
		{ id: 'clopen', label: 'Clopen', dirs: [getLegacySkillsDir()] },
		{ id: 'claude', label: 'Claude Code', dirs: [join(home, '.claude', 'skills')] },
		{ id: 'codex', label: 'Codex', dirs: [join(home, '.codex', 'skills')] },
		{ id: 'opencode', label: 'OpenCode', dirs: [join(home, '.config', 'opencode', 'skills'), join(home, '.config', 'opencode', 'skill')] },
		{ id: 'copilot', label: 'Copilot', dirs: [join(home, '.copilot', 'skills')] },
		{ id: 'qwen', label: 'Qwen Code', dirs: [join(home, '.qwen', 'skills')] },
		{ id: 'pi', label: 'Pi', dirs: [join(home, '.pi', 'agent', 'skills')] },
		{ id: 'grok-build', label: 'Grok Build', dirs: [join(home, '.cursor', 'skills')] }
	];
}

export function skillLocation(id: SkillLocationId): SkillLocation {
	return skillLocations().find(location => location.id === id)!;
}

export function isSkillLocationId(value: unknown): value is SkillLocationId {
	return typeof value === 'string' && (SKILL_LOCATION_IDS as readonly string[]).includes(value);
}

/** Every folder a skill may live in — what a mentioned skill is allowed to point at. */
export function allSkillDirs(): string[] {
	return skillLocations().flatMap(location => location.dirs);
}

/** A path for people to read: the home directory shortened to `~`. */
export function displaySkillPath(path: string): string {
	const home = getUserHomeDir();
	return path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`) ? `~${path.slice(home.length)}` : path;
}

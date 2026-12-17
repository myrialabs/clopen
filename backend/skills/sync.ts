/**
 * Delivering skills to each engine — in place, never by copying.
 *
 * Every engine is handed the folders of the skills it may load on its own
 * (`automaticSkills`: on, in the active Profile, `auto`-triggered, allowed on
 * that engine) and is kept from loading anything else it would find by
 * itself. Several engines read the user's shared folders on their own whatever
 * Clopen isolates, so "deliver" also means "switch off what isn't wanted".
 * Each mechanism below was verified against the engine itself (2026-12):
 *
 *   - Claude   reads only its isolated config dir → one link per skill there.
 *   - Codex    reads `$HOME/.agents/skills` despite `CODEX_HOME` → every other
 *              skill there is switched off with `skills.config` (per SKILL.md
 *              path; a folder entry does nothing), and wanted skills that live
 *              elsewhere go in the prompt (`skills.config` cannot add a path).
 *   - Qwen     reads `~/.agents/skills` and `~/.qwen/skills` → its
 *              system-settings file adds the other folders (`skills.directories`,
 *              which takes a parent folder) and hides the rest by name
 *              (`skills.disabled`).
 *   - Copilot  with `COPILOT_HOME` isolated reads none of the user's folders →
 *              `skillDirectories` per session, one entry per skill folder.
 *   - Pi       reads `~/.agents/skills` → its loader drops what isn't wanted and
 *              takes the rest as `additionalSkillPaths`.
 *   - OpenCode reads `~/.agents/skills` and `~/.claude/skills` →
 *              `OPENCODE_DISABLE_EXTERNAL_SKILLS` turns that off (it also stops
 *              the repo's `.agents/skills`/`.claude/skills`, which the project
 *              bridge then delivers) and the skills go in the prompt, the one
 *              channel its shared server can scope per session.
 *   - Cline, Grok Build read no skill folder as Clopen runs them → the prompt.
 *
 * Nothing here throws: a stream never fails because skills couldn't be set up.
 */

import { join, dirname, resolve, sep } from 'path';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, readdir, readlink, symlink, unlink } from 'node:fs/promises';
import { debug } from '$shared/utils/logger';
import { getEngineUserConfigDir, getUserHomeDir } from '$backend/utils/paths';
import { resolveArtifact, materializeArtifacts, writeManagedBlock, markersForType, ARTIFACT_ENGINES, type ArtifactEngine } from '$backend/artifacts';
import { automaticSkills, skillCatalog, type SkillEntry } from './catalog';
import { getSharedSkillsDir } from './locations';

/** Kept for backwards-compatible imports; identical to {@link ArtifactEngine}. */
export type SkillEngine = ArtifactEngine;

/** Engines whose skills reach the model only through the prompt preamble. */
const PROMPT_ENGINES: readonly ArtifactEngine[] = ['opencode', 'cline', 'grok-build'];

function buildSkillsPreamble(items: SkillEntry[]): string {
	if (items.length === 0) return '';
	const lines: string[] = [
		'# Available Skills',
		'',
		'You have access to the following skills. Each is a set of instructions for a',
		'specific kind of task. When the user\'s request matches a skill\'s purpose, READ',
		'its SKILL.md file with your file-reading tool to load the full instructions',
		'before proceeding. Only load a skill when it is relevant.',
		''
	];
	for (const skill of items) {
		lines.push(`- **${skill.name}** — ${skill.description}`);
		lines.push(`  Instructions: ${skill.skillMd}`);
	}
	return lines.join('\n');
}

function isUnder(path: string, dir: string): boolean {
	const base = resolve(dir);
	const target = resolve(path);
	return target === base || target.startsWith(base + sep);
}

/**
 * The skills preamble an engine's prompt carries: everything for the engines
 * whose only channel is the prompt, and for Codex just the wanted skills it
 * can't read from `~/.agents/skills` itself. Empty for the engines that get
 * their skills natively.
 */
export function buildSkillsPromptContext(engine: ArtifactEngine, profileId?: number): string {
	if (PROMPT_ENGINES.includes(engine)) return buildSkillsPreamble(automaticSkills(engine, profileId));
	if (engine === 'codex') {
		const shared = getSharedSkillsDir();
		return buildSkillsPreamble(automaticSkills('codex', profileId).filter(skill => !isUnder(skill.dir, shared)));
	}
	return '';
}

/** Skill folders directly inside `root`, by name. */
function skillFoldersIn(root: string): { name: string; dir: string }[] {
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return [];
	}
	return names
		.filter(name => !name.startsWith('.'))
		.map(name => ({ name, dir: join(root, name) }))
		.filter(({ dir }) => {
			try {
				return statSync(dir).isDirectory() && existsSync(join(dir, 'SKILL.md'));
			} catch {
				return false;
			}
		});
}

/**
 * Codex `skills.config` entries switching off every skill in `~/.agents/skills`
 * this stream must not load. Wanted skills there stay on and Codex loads them
 * as its own.
 */
export function codexSkillOverrides(profileId?: number): { path: string; enabled: false }[] {
	const wanted = new Set(automaticSkills('codex', profileId).map(skill => resolve(skill.dir)));
	return skillFoldersIn(getSharedSkillsDir())
		.filter(({ dir }) => !wanted.has(resolve(dir)))
		.map(({ dir }) => ({ path: join(dir, 'SKILL.md'), enabled: false as const }));
}

/** Copilot `skillDirectories`: one folder per skill, read where it lives. */
export function copilotSkillDirectories(profileId?: number): string[] {
	return automaticSkills('copilot', profileId).map(skill => skill.dir);
}

/**
 * Qwen's `skills` settings. Qwen loads `~/.agents/skills` and `~/.qwen/skills`
 * itself, plus every folder in `directories` (which must be a parent folder:
 * a single skill folder is not picked up). Whatever that brings in beyond the
 * wanted set is hidden by name.
 */
export function qwenSkillSettings(profileId?: number): { directories: string[]; disabled: string[] } {
	const home = getUserHomeDir();
	const native = [getSharedSkillsDir(), join(home, '.qwen', 'skills')];
	const wanted = automaticSkills('qwen', profileId);
	const directories = [...new Set(wanted.map(skill => dirname(skill.dir)))]
		.filter(parent => !native.some(dir => resolve(dir) === resolve(parent)));
	const wantedSlugs = new Set(wanted.map(skill => skill.slug));
	const loaded = [...native, ...directories].flatMap(root => skillFoldersIn(root).map(found => found.name));
	const disabled = [...new Set(loaded.filter(name => !wantedSlugs.has(name)))].sort();
	return { directories, disabled };
}

/**
 * Pi: the wanted SKILL.md files it would not find itself, and a filter for
 * what its loader found in `~/.agents/skills` — kept only when it is wanted.
 * Wanted skills already there are left to Pi; adding them again would make it
 * load each twice and warn.
 */
export function piSkillPlan(profileId?: number): { paths: string[]; keep: (filePath: string) => boolean } {
	const wanted = automaticSkills('pi', profileId);
	const wantedDirs = new Set(wanted.map(skill => resolve(skill.dir)));
	const shared = getSharedSkillsDir();
	// Named both ways — through the link and where it leads — since a loader
	// may report either for a linked skill folder.
	const unwanted = new Set(
		skillFoldersIn(shared)
			.filter(({ dir }) => !wantedDirs.has(resolve(dir)))
			.flatMap(({ dir }) => [resolve(dir, 'SKILL.md'), resolve(realpathOr(dir), 'SKILL.md')])
	);
	return {
		paths: wanted.filter(skill => !isUnder(skill.dir, shared)).map(skill => skill.skillMd),
		keep: (filePath) => !unwanted.has(resolve(filePath))
	};
}

function realpathOr(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * Claude reads skills from its isolated config dir. Each wanted skill is a link
 * there to the folder where the skill lives; links to anything else are
 * removed. A real folder in that dir is left alone — Claude's own skill tools
 * write there, and it is the user's.
 */
async function linkClaudeSkills(profileId?: number): Promise<void> {
	const target = join(getEngineUserConfigDir('claude'), 'skills');
	const wanted = new Map(automaticSkills('claude', profileId).map(skill => [skill.slug, skill.dir]));
	await mkdir(target, { recursive: true });

	for (const name of await readdir(target)) {
		const path = join(target, name);
		const info = await lstat(path).catch(() => null);
		if (!info?.isSymbolicLink()) continue;
		const pointsTo = await readlink(path).catch(() => null);
		if (wanted.get(name) !== pointsTo) await unlink(path).catch(() => {});
	}

	for (const [slug, dir] of wanted) {
		const path = join(target, slug);
		if (await lstat(path).catch(() => null)) continue;
		await symlink(dir, path, 'dir').catch((error) => debug.warn('skills', `⚠️ Could not link ${slug} for Claude:`, error));
	}
}

/**
 * Remove the `CLOPEN:SKILLS` block older versions wrote into an engine's
 * memory file (AGENTS.md / CLAUDE.md / QWEN.md). Skills never go there now, and
 * a stale block would keep advertising skills that were switched off.
 */
async function stripLegacySkillsBlock(engine: ArtifactEngine): Promise<void> {
	const ctx = { engine, scope: 'global' } as const;
	const memoryFile = resolveArtifact('instruction', ctx).locateEffective(ctx);
	if (memoryFile && existsSync(memoryFile)) await writeManagedBlock(memoryFile, '', markersForType('skill'));
}

/**
 * Stream-start work for one engine. Most engines take their skills as per-query
 * options (see the functions above, read by each adapter); this does the parts
 * that live on disk. Safe to call on every turn.
 */
export async function syncSkills(engine: SkillEngine, profileId?: number): Promise<void> {
	try {
		await stripLegacySkillsBlock(engine);
		if (engine === 'claude') await linkClaudeSkills(profileId);
	} catch (error) {
		debug.warn('skills', `⚠️ Skill sync for ${engine} failed (continuing without):`, error);
	}
}

/**
 * Remove everything earlier versions materialized for the separate Commands
 * feature: the per-engine command/prompt directories AND any `CLOPEN:COMMANDS`
 * block left inside a memory file.
 *
 * Commands are `slash` Skills now and are expanded by Clopen before the prompt
 * reaches the engine (see `./invoke.ts`), so nothing should be written to those
 * locations any more. Without this sweep a renamed or deleted command would keep
 * being offered by Claude's or Codex's own command picker forever.
 */
export async function stripLegacyCommandArtifacts(engine: ArtifactEngine): Promise<void> {
	try {
		const ctx = { engine, scope: 'global' } as const;
		const resolution = resolveArtifact('command', ctx);
		const memoryFile = resolveArtifact('instruction', ctx).locateEffective(ctx);
		if (resolution.format === 'folder-md' || resolution.format === 'single-md') {
			const dir = resolution.locateEffective(ctx);
			if (dir && existsSync(dir)) {
				// Clopen-owned isolated dir: everything in it was a materialized command.
				await materializeArtifacts('command', ctx, { enabled: [], managedSlugs: [] });
				return;
			}
		}
		if (memoryFile && existsSync(memoryFile)) await writeManagedBlock(memoryFile, '', markersForType('command'));
	} catch (error) {
		debug.warn('skills', `⚠️ Legacy command cleanup for ${engine} failed (continuing):`, error);
	}
}

/** Re-link Claude's skills after a change, so the next turn needs no work. */
export async function syncSkillsAllEngines(): Promise<void> {
	skillCatalog.invalidate();
	await Promise.all(ARTIFACT_ENGINES.map(engine => syncSkills(engine)));
}

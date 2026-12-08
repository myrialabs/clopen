import { basename, join } from 'path';
import { tmpdir } from 'os';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { getClopenDir, getEngineUserConfigDir, getUserHomeDir } from '$backend/utils/paths';
import { getLegacySkillsDir, getSharedSkillsDir } from '$backend/skills/locations';
import { applySkillFields, parseSkillMd, serializeSkillMd } from '$backend/skills/spec';
import { hashSkillFolder, isLink, writeInvocationPolicy } from '$backend/skills/store';
import { debug } from '$shared/utils/logger';

export const description = 'Move skills to ~/.agents/skills and keep only their settings in the database';

/**
 * Skills used to live twice: a SKILL.md under `{clopenDir}/skills/<slug>/` and
 * a `skills` row repeating its name, description, triggers, hint and `uses`.
 * Clopen then copied each one into every engine's own folder — including the
 * user's real `~/.qwen/skills` and `~/.copilot/skills`.
 *
 * Now the folder is the skill, and it lives in `~/.agents/skills`, which every
 * tool shares. This migration:
 *   1. backs up Clopen's store and every copy it is about to remove, under
 *      `{clopenDir}/backups/skills-<time>/`;
 *   2. writes what only the database knew (the display name, the triggers) into
 *      each SKILL.md, so nothing is lost when the row goes;
 *   3. moves each skill to `~/.agents/skills/<slug>/`. When that folder already
 *      holds the same files the two are the same skill; when it holds a
 *      different skill, neither is touched — Clopen's stays where it is and
 *      stays the one in use (`location = 'clopen'`);
 *   4. removes the copies earlier versions made: in the user's `~/.qwen` and
 *      `~/.copilot` only a copy whose files are byte-for-byte the skill's own
 *      (a folder that differs is the user's), in Clopen's own Claude and Pi
 *      config dirs any copy of a known skill (a stale one would shadow it);
 *   5. keeps the settings (on/off, provenance) in `skill_settings` and drops
 *      the old table;
 *   6. moves folders in Clopen's old store the table never knew as well, so no
 *      skill is left in a folder nothing reads;
 *   7. moves to the backup the copies earlier versions left in `~/.copilot`
 *      and `~/.qwen` of skills Clopen no longer has (deleting a skill used to
 *      leave them behind).
 *
 * Every step is skipped, not forced, when its precondition doesn't hold, so a
 * second run — or a run against a database whose files aren't beside it — can
 * only do less, never destroy.
 */

interface LegacySkillRow {
	slug: string;
	name: string;
	description: string;
	source: string;
	marketplace_ref: string | null;
	version: string | null;
	license: string | null;
	is_enabled: number;
	created_at: string;
	triggers?: string | null;
	argument_hint?: string | null;
	uses?: string | null;
}

function tableExists(db: DatabaseConnection, table: string): boolean {
	return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
}

function parseUses(raw: string | null | undefined): string[] {
	try {
		const parsed = JSON.parse(raw ?? '[]');
		return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
	} catch {
		return [];
	}
}

function normaliseTriggers(raw: string | null | undefined): string {
	const set = new Set((raw ?? '').split(',').map(t => t.trim().toLowerCase()));
	const ordered = ['auto', 'slash'].filter(t => set.has(t));
	return (ordered.length ? ordered : ['auto']).join(',');
}

/** Write the row's fields into the SKILL.md in `dir`. False when there is none to update. */
function writeRowIntoFile(dir: string, row: LegacySkillRow): boolean {
	const file = join(dir, 'SKILL.md');
	try {
		const parsed = parseSkillMd(readFileSync(file, 'utf8'));
		const triggers = normaliseTriggers(row.triggers);
		parsed.frontmatter = applySkillFields(parsed.frontmatter, {
			slug: row.slug,
			displayName: row.name,
			description: row.description.trim() || parsed.frontmatter.description || row.name,
			license: row.license,
			triggers,
			argumentHint: row.argument_hint,
			uses: parseUses(row.uses)
		});
		writeFileSync(file, serializeSkillMd(parsed), 'utf8');
		writeInvocationPolicy(dir, !triggers.split(',').includes('auto'));
		return true;
	} catch (error) {
		debug.warn('migration', `Could not update ${file}:`, error);
		return false;
	}
}

/** Copy `from` into the backup under `name`, once. */
function backUp(from: string, backupRoot: string, name: string): boolean {
	const to = join(backupRoot, name);
	if (existsSync(to)) return true;
	try {
		mkdirSync(join(to, '..'), { recursive: true });
		cpSync(from, to, { recursive: true, dereference: false, verbatimSymlinks: true });
		return true;
	} catch (error) {
		debug.warn('migration', `Could not back up ${from}; leaving it in place:`, error);
		return false;
	}
}

export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Moving skills to ~/.agents/skills...');

	db.exec(`
		CREATE TABLE IF NOT EXISTS skill_settings (
			slug            TEXT     PRIMARY KEY,
			is_enabled      INTEGER  NOT NULL DEFAULT 1,
			engines         TEXT     NOT NULL DEFAULT '[]',
			location        TEXT,
			source          TEXT     NOT NULL DEFAULT 'external',
			marketplace_ref TEXT,
			version         TEXT,
			created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
		)
	`);

	const legacyRoot = getLegacySkillsDir();
	const sharedRoot = getSharedSkillsDir();
	const home = getUserHomeDir();
	const backupRoot = join(getClopenDir(), 'backups', `skills-${new Date().toISOString().replace(/[:.]/g, '-')}`);
	const counts = { moved: 0, kept: 0, copies: 0, leftovers: 0 };

	if (existsSync(legacyRoot) && readdirSync(legacyRoot).some(name => !name.startsWith('.'))) {
		backUp(legacyRoot, backupRoot, 'clopen-store');
	}

	if (tableExists(db, 'skills')) {
		const rows = db.prepare(`SELECT * FROM skills ORDER BY created_at ASC`).all() as LegacySkillRow[];
		for (const row of rows) moveRegisteredSkill(db, row, { legacyRoot, sharedRoot, home, backupRoot, counts });
		db.exec('DROP TABLE skills');
	}

	moveUnregisteredSkills(db, { legacyRoot, sharedRoot, backupRoot, counts });
	moveLeftoverCopies(db, { home, backupRoot, counts });

	debug.log(
		'migration',
		`Skills: ${counts.moved} moved to ${sharedRoot}, ${counts.kept} kept in ${legacyRoot}, ` +
			`${counts.copies} old engine copies and ${counts.leftovers} leftovers removed` +
			(existsSync(backupRoot) ? ` (backup: ${backupRoot})` : '')
	);
};

interface Context {
	legacyRoot: string;
	sharedRoot: string;
	home: string;
	backupRoot: string;
	counts: { moved: number; kept: number; copies: number; leftovers: number };
}

/**
 * Move `src` to `dst` unless a different skill is already there. Returns
 * whether `src` is gone (moved, or identical to what `dst` already held).
 * `prepare` writes what the file must carry before it counts as moved.
 */
function moveSkillFolder(src: string, dst: string, sharedRoot: string, prepare: (dir: string) => boolean): boolean {
	const srcHash = hashSkillFolder(src);
	if (!srcHash) return false;
	const dstHash = hashSkillFolder(dst);
	if (dstHash === null && !existsSync(dst)) {
		try {
			mkdirSync(sharedRoot, { recursive: true });
			cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
			if (prepare(dst) && hashSkillFolder(dst)) {
				rmSync(src, { recursive: true, force: true });
				return true;
			}
		} catch (error) {
			debug.warn('migration', `Could not move ${src}; it stays where it is:`, error);
		}
		// The copy can't be trusted; the original stays the skill.
		rmSync(dst, { recursive: true, force: true });
		return false;
	}
	if (dstHash === srcHash || sameOncePrepared(src, dstHash, prepare)) {
		// Already shared: file for file, or exactly what this migration would
		// have written (another Clopen — a dev build, a second data dir — moved
		// the same skill first).
		prepare(dst);
		rmSync(src, { recursive: true, force: true });
		return true;
	}
	// A different skill already has this name in ~/.agents/skills: both stay.
	return false;
}

/** Whether `src`, once `prepare` has run on a scratch copy, holds exactly the files hashed as `dstHash`. */
function sameOncePrepared(src: string, dstHash: string | null, prepare: (dir: string) => boolean): boolean {
	if (!dstHash) return false;
	const scratch = mkdtempSync(join(tmpdir(), 'clopen-skill-'));
	try {
		const copy = join(scratch, basename(src));
		cpSync(src, copy, { recursive: true, verbatimSymlinks: true });
		return prepare(copy) && hashSkillFolder(copy) === dstHash;
	} catch {
		return false;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** A skill the old table knew: its copies go, it moves, and its settings stay. */
function moveRegisteredSkill(db: DatabaseConnection, row: LegacySkillRow, ctx: Context): void {
	const source = ['custom', 'imported', 'marketplace'].includes(row.source) ? row.source : 'custom';
	const src = join(ctx.legacyRoot, row.slug);
	const srcHash = hashSkillFolder(src);
	// Folders earlier versions copied enabled skills into. Qwen's and Copilot's
	// are the user's own, so only an exact copy goes. Claude's and Pi's are
	// Clopen's isolated config dirs, which it always pruned at will: a copy there
	// that no longer matches is a stale one that would shadow the real skill.
	const copyDirs: { name: string; dir: string; exactOnly: boolean }[] = [
		{ name: 'qwen', dir: join(ctx.home, '.qwen', 'skills'), exactOnly: true },
		{ name: 'copilot', dir: join(ctx.home, '.copilot', 'skills'), exactOnly: true },
		{ name: 'claude-engine', dir: join(getEngineUserConfigDir('claude'), 'skills'), exactOnly: false },
		{ name: 'pi-engine', dir: join(getEngineUserConfigDir('pi'), 'skills'), exactOnly: false }
	];

	// Copies first, while the original they were made from is still here to compare.
	for (const { name, dir, exactOnly } of copyDirs) {
		const copy = join(dir, row.slug);
		if (!existsSync(copy) && !isLink(copy)) continue;
		if (exactOnly && (!srcHash || hashSkillFolder(copy) !== srcHash)) continue;
		if (!backUp(copy, ctx.backupRoot, join(name, row.slug))) continue;
		rmSync(copy, { recursive: true, force: true });
		ctx.counts.copies++;
	}

	let location: string | null = null;
	if (srcHash) {
		if (moveSkillFolder(src, join(ctx.sharedRoot, row.slug), ctx.sharedRoot, dir => writeRowIntoFile(dir, row))) {
			ctx.counts.moved++;
		} else {
			// Clopen's version keeps working as it did, where it is.
			writeRowIntoFile(src, row);
			location = 'clopen';
			ctx.counts.kept++;
		}
	}

	db.prepare(
		`INSERT OR IGNORE INTO skill_settings (slug, is_enabled, engines, location, source, marketplace_ref, version, created_at)
		 VALUES (?, ?, '[]', ?, ?, ?, ?, ?)`
	).run(row.slug, row.is_enabled, location, source, row.marketplace_ref, row.version, row.created_at);
}

/**
 * Folders in Clopen's old store the table never knew (written by hand, or by
 * a build that kept no row) move too, so no skill is left behind in a folder
 * nothing else reads. A clash kept on purpose (`location = 'clopen'`) stays.
 */
function moveUnregisteredSkills(db: DatabaseConnection, ctx: Omit<Context, 'home'>): void {
	let names: string[];
	try {
		names = readdirSync(ctx.legacyRoot);
	} catch {
		return;
	}
	const pinned = new Set(
		(db.prepare(`SELECT slug FROM skill_settings WHERE location = 'clopen'`).all() as { slug: string }[]).map(row => row.slug)
	);
	for (const name of names) {
		if (name.startsWith('.') || pinned.has(name)) continue;
		const src = join(ctx.legacyRoot, name);
		if (moveSkillFolder(src, join(ctx.sharedRoot, name), ctx.sharedRoot, () => true)) ctx.counts.moved++;
	}
}

/**
 * Copies earlier versions left in `~/.copilot/skills` and `~/.qwen/skills` of
 * skills Clopen no longer has. Clopen pruned only skills it still knew, so
 * deleting one left its copies behind — invisible until skills were read in
 * place, when each showed up, on, often twice.
 *
 * A copy is Clopen's when its frontmatter carries `triggers` (a key only
 * Clopen writes), or when the same files sit in both folders (only Clopen's
 * sync wrote to both). Skills Clopen created, imported or installed are not
 * leftovers. Each goes to the backup, never straight to deletion; anything
 * else is the user's and stays.
 */
function moveLeftoverCopies(db: DatabaseConnection, ctx: Pick<Context, 'home' | 'backupRoot' | 'counts'>): void {
	const known = new Set(
		(db.prepare(`SELECT slug FROM skill_settings WHERE source <> 'external'`).all() as { slug: string }[]).map(row => row.slug)
	);
	const roots = { copilot: join(ctx.home, '.copilot', 'skills'), qwen: join(ctx.home, '.qwen', 'skills') };
	const list = (root: string): string[] => {
		try {
			return readdirSync(root).filter(name => !name.startsWith('.') && existsSync(join(root, name, 'SKILL.md')));
		} catch {
			return [];
		}
	};
	const writtenByClopen = (dir: string): boolean => {
		try {
			return parseSkillMd(readFileSync(join(dir, 'SKILL.md'), 'utf8')).frontmatter.triggers !== undefined;
		} catch {
			return false;
		}
	};
	const inBoth = new Set(
		list(roots.copilot).filter(name => {
			const hash = hashSkillFolder(join(roots.copilot, name));
			return hash !== null && hash === hashSkillFolder(join(roots.qwen, name));
		})
	);

	for (const [name, root] of Object.entries(roots)) {
		for (const slug of list(root)) {
			if (known.has(slug)) continue;
			const dir = join(root, slug);
			if (!inBoth.has(slug) && !writtenByClopen(dir)) continue;
			if (!backUp(dir, ctx.backupRoot, join(`leftover-${name}`, slug))) continue;
			rmSync(dir, { recursive: true, force: true });
			ctx.counts.leftovers++;
		}
	}
}

export const down = (db: DatabaseConnection): void => {
	// The files stay in ~/.agents/skills, where older versions don't look; this
	// only restores a table they can start with.
	db.exec(`
		CREATE TABLE IF NOT EXISTS skills (
			id              INTEGER  PRIMARY KEY AUTOINCREMENT,
			slug            TEXT     NOT NULL UNIQUE,
			name            TEXT     NOT NULL,
			description     TEXT     NOT NULL DEFAULT '',
			source          TEXT     NOT NULL DEFAULT 'custom',
			marketplace_ref TEXT,
			version         TEXT,
			license         TEXT,
			is_enabled      INTEGER  NOT NULL DEFAULT 1,
			created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
			triggers        TEXT     NOT NULL DEFAULT 'auto',
			argument_hint   TEXT,
			uses            TEXT     NOT NULL DEFAULT '[]'
		)
	`);
	db.exec(`
		INSERT OR IGNORE INTO skills (slug, name, source, marketplace_ref, version, is_enabled, created_at)
		SELECT slug, slug, CASE WHEN source = 'external' THEN 'imported' ELSE source END, marketplace_ref, version, is_enabled, created_at
		FROM skill_settings
	`);
	db.exec('DROP TABLE IF EXISTS skill_settings');
};

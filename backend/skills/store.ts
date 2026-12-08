/**
 * Skill folders on disk — the only copy of a skill.
 *
 * A skill is a folder with a `SKILL.md` (and optionally bundled `scripts/`,
 * `references/`, `assets/`) in one of the locations of `./locations.ts`. New
 * skills are written to `~/.agents/skills/<slug>/`; an existing skill is edited
 * where it lives. Nothing here copies a skill anywhere else: each engine is
 * pointed at the folder itself (see `./sync.ts`).
 */

import { join, dirname } from 'path';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile, lstat, unlink } from 'node:fs/promises';
import { debug } from '$shared/utils/logger';
import { getSharedSkillsDir } from './locations';

export { getSharedSkillsDir, getLegacySkillsDir } from './locations';

/** Where a new skill is created. */
export function newSkillDir(slug: string): string {
	return join(getSharedSkillsDir(), slug);
}

/** Read a SKILL.md, or null when it is missing or unreadable. */
export async function readSkillFile(skillMd: string): Promise<string | null> {
	try {
		return await readFile(skillMd, 'utf8');
	} catch {
		return null;
	}
}

/** Create or overwrite the SKILL.md of the skill in `dir`. */
export async function writeSkillMd(dir: string, content: string): Promise<void> {
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'SKILL.md'), content, 'utf8');
	debug.log('skills', `💾 Wrote ${join(dir, 'SKILL.md')}`);
}

/**
 * Write a bundled file (e.g. `scripts/run.py`) inside a skill folder. The
 * relative path is sanitised to stay inside the folder.
 */
export async function writeSkillResource(dir: string, relativePath: string, content: string | Uint8Array): Promise<void> {
	const safeRel = relativePath.replace(/\\/g, '/').replace(/(^|\/)\.\.(\/|$)/g, '/').replace(/^\/+/, '');
	if (!safeRel || safeRel === 'SKILL.md') return;
	const dest = join(dir, safeRel);
	await mkdir(dirname(dest), { recursive: true });
	await writeFile(dest, content);
}

/**
 * Remove a skill folder. A linked folder loses only the link: what it points
 * at belongs to whoever made the link (skillshare, `npx skills`, the user).
 */
export async function deleteSkillFolder(dir: string): Promise<void> {
	try {
		if ((await lstat(dir)).isSymbolicLink()) {
			await unlink(dir);
			debug.log('skills', `🗑️ Removed skill link ${dir}`);
			return;
		}
	} catch {
		return;
	}
	await rm(dir, { recursive: true, force: true });
	debug.log('skills', `🗑️ Removed skill folder ${dir}`);
}

const POLICY_FILE = join('agents', 'openai.yaml');
const POLICY_LINE = /allow_implicit_invocation:\s*\S+/;
const COMMAND_ONLY_POLICY = 'policy:\n  allow_implicit_invocation: false\n';

/**
 * Keep Codex from picking a command-only skill on its own.
 *
 * Codex ignores `disable-model-invocation` (verified on codex-cli 0.159): it
 * reads `agents/openai.yaml` beside the SKILL.md, where
 * `policy.allow_implicit_invocation: false` leaves the skill invocable by name
 * only. Clopen withholds such a skill from every engine anyway; this is for the
 * Codex CLI the user runs outside Clopen, which reads the same folder.
 *
 * Only the one line is touched in a file Clopen did not write.
 */
export function writeInvocationPolicy(dir: string, commandOnly: boolean): void {
	const file = join(dir, POLICY_FILE);
	try {
		const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
		if (commandOnly) {
			let next: string;
			if (current === null) next = COMMAND_ONLY_POLICY;
			else if (POLICY_LINE.test(current)) next = current.replace(POLICY_LINE, 'allow_implicit_invocation: false');
			else if (/^policy:\s*$/m.test(current)) next = current.replace(/^policy:\s*$/m, 'policy:\n  allow_implicit_invocation: false');
			else next = `${current.replace(/\s*$/, '')}\n${COMMAND_ONLY_POLICY}`;
			if (next === current) return;
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, next, 'utf8');
			return;
		}
		if (current === null) return;
		if (current === COMMAND_ONLY_POLICY) {
			rmSync(file, { force: true });
			try { rmdirSync(dirname(file)); } catch { /* holds other files */ }
			return;
		}
		if (POLICY_LINE.test(current)) writeFileSync(file, current.replace(POLICY_LINE, 'allow_implicit_invocation: true'), 'utf8');
	} catch (error) {
		debug.warn('skills', `⚠️ Could not update ${file}:`, error);
	}
}

/**
 * A fingerprint of everything in a skill folder: relative paths and bytes.
 * Two folders with the same hash hold the same skill, which is how the
 * migration tells a copy Clopen made from a different skill of the same name.
 */
export function hashSkillFolder(dir: string): string | null {
	const hash = createHash('sha256');
	const walk = (current: string, prefix: string): boolean => {
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			return false;
		}
		for (const entry of entries) {
			const path = join(current, entry.name);
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
			let info;
			try {
				info = statSync(path);
			} catch {
				continue;
			}
			if (info.isDirectory()) {
				walk(path, relative);
			} else if (info.isFile()) {
				hash.update(relative).update('\0').update(readFileSync(path)).update('\0');
			}
		}
		return true;
	};
	if (!existsSync(join(dir, 'SKILL.md')) || !walk(dir, '')) return null;
	return hash.digest('hex');
}

/** Whether `path` is a link rather than a real folder. */
export function isLink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

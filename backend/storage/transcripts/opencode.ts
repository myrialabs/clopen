/**
 * Open Code sessions: rows in Open Code 2's one database
 * (`v2/opencode/opencode.db`, table `session_v2`).
 *
 * Read with a read-only connection. Removed only through Open Code's own API
 * (`sessions.remove`), never by writing to its database: the schema is Open
 * Code's, it migrates it, and the in-process host holds it open. A session's
 * bytes are not apportioned — that would mean grouping every row of a gigabyte
 * table — so the store reports its database size as a whole and sessions by
 * count. The database does not shrink when rows go; Open Code reuses the space.
 *
 * Until the host first starts after the upgrade, sessions still sit in Open
 * Code 1's per-scope databases (`pool/<scope>/opencode/opencode.db`); they are
 * listed from there so nothing looks lost, and are moved over on that start
 * (see adapters/opencode/legacy.ts).
 */

import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { openCodeDatabasePath, openCodeDataRoot } from '$backend/engine/adapters/opencode/host';
import { legacyDatabases, legacyPoolDir } from '$backend/engine/adapters/opencode/legacy';
import { debug } from '$shared/utils/logger';
import type { TranscriptEntry, TranscriptRemoval, TranscriptStore } from './types';

/** Group key of sessions still in an Open Code 1 database — listed, not removable. */
const LEGACY_KEY = 'opencode-v1';

/** Every Open Code session database on disk. */
export async function openCodeDatabases(): Promise<{ file: string; legacy: boolean }[]> {
	const found: { file: string; legacy: boolean }[] = [];
	if (existsSync(openCodeDatabasePath())) found.push({ file: openCodeDatabasePath(), legacy: false });
	for (const entry of await legacyDatabases()) found.push({ file: entry.file, legacy: true });
	return found;
}

interface SessionRow {
	id: string;
	parent_id: string | null;
	directory: string | null;
	time_updated: number | null;
}

function readSessions(file: string, legacy: boolean): SessionRow[] {
	let db: Database | null = null;
	try {
		db = new Database(file, { readonly: true });
		return db.prepare(`SELECT id, parent_id, directory, time_updated FROM ${legacy ? 'session' : 'session_v2'}`).all() as SessionRow[];
	} catch (error) {
		debug.warn('storage', `Could not read Open Code sessions from ${file}:`, error);
		return [];
	} finally {
		db?.close();
	}
}

export const openCodeTranscripts: TranscriptStore = {
	engine: 'opencode',
	roots: () => [openCodeDataRoot(), legacyPoolDir()],

	async list() {
		const entries: TranscriptEntry[] = [];
		for (const { file, legacy } of await openCodeDatabases()) {
			for (const row of readSessions(file, legacy)) {
				entries.push({
					engine: 'opencode',
					id: row.id,
					paths: [],
					bytes: 0,
					mtimeMs: row.time_updated ?? 0,
					projectKey: legacy ? LEGACY_KEY : null,
					projectPath: row.directory,
					parentId: row.parent_id
				});
			}
		}
		return entries;
	},

	async exists(id) {
		for (const { file, legacy } of await openCodeDatabases()) {
			if (readSessions(file, legacy).some(row => row.id === id)) return true;
		}
		return false;
	},

	async remove(entries) {
		const result: TranscriptRemoval = { freedBytes: 0, removed: 0, errors: [] };
		const removable = entries.filter(entry => entry.projectKey !== LEGACY_KEY);
		if (removable.length === 0) return result;

		try {
			const { ensureHost } = await import('$backend/engine/adapters/opencode/host');
			const host = await ensureHost();
			// Children first, so a parent is never removed while a child that is
			// being removed in the same pass still points at it.
			const ids = new Set(removable.map(entry => entry.id));
			const depth = (entry: TranscriptEntry): number => {
				let d = 0;
				let parent = entry.parentId;
				while (parent && ids.has(parent) && d < 64) {
					d++;
					parent = removable.find(e => e.id === parent)?.parentId ?? null;
				}
				return d;
			};
			const ordered = [...removable].sort((a, b) => depth(b) - depth(a));
			for (const entry of ordered) {
				try {
					await host.sessions.remove({ sessionID: entry.id });
					result.removed++;
				} catch (error) {
					result.errors.push(`${entry.id}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		} catch (error) {
			result.errors.push(`Open Code is unavailable: ${error instanceof Error ? error.message : String(error)}`);
		}
		return result;
	}
};

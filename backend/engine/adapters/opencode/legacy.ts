/**
 * What Open Code 1 left behind, and carrying it into Open Code 2.
 *
 * Open Code 1 ran as pooled `opencode serve` child processes, one data dir per
 * Profile scope (`pool/<scope>/opencode/opencode.db`). Open Code 2 runs in
 * process with ONE database. On the first start after the upgrade:
 *
 * 1. Servers a crashed Clopen left running are stopped — they hold the very
 *    databases about to be moved.
 * 2. The default scope's database becomes Open Code 2's database (moved, not
 *    copied: it can be a gigabyte). Open Code 2 migrates it in place the first
 *    time it opens it, keeping every session id, so chats started on Open Code
 *    1 resume where they left off.
 * 3. Sessions of the other scopes are merged into it, then the old pool is set
 *    aside as `legacy-v1/` for Settings → Storage to reclaim.
 *
 * Every step is best-effort and logged: a failure leaves Open Code 2 starting
 * with whatever was carried over, never failing to start.
 */

import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { settingsQueries } from '$backend/database/queries';
import { getEngineUserConfigDir } from '$backend/utils/paths';
import { debug } from '$shared/utils/logger';

/** Open Code 1 kept its pooled servers here so a restart could reclaim them. */
const REGISTRY_DB_KEY = 'opencode.server.registry';
/** Keys of the single-server builds before the pool. */
const LEGACY_DB_KEYS = ['opencode.server.url', 'opencode.server.datadir'];
/** Base64url of Open Code 1's unconstrained scope key (`mcp:*|agents:*`). */
const DEFAULT_SCOPE_DIR = Buffer.from('mcp:*|agents:*').toString('base64url');
/** Open Code 1 tables a session lives in, parents first. */
const SESSION_TABLES = ['project', 'session', 'message', 'part'];

export function legacyPoolDir(): string {
	return join(getEngineUserConfigDir('opencode'), 'pool');
}

/** Where the Open Code 1 pool is set aside once its sessions are carried over. */
export function legacyArchiveDir(): string {
	return join(getEngineUserConfigDir('opencode'), 'legacy-v1');
}

/** Open Code 1 session databases still in the pool, one per scope. */
export async function legacyDatabases(): Promise<{ scope: string; file: string }[]> {
	let scopes: string[];
	try {
		scopes = await readdir(legacyPoolDir());
	} catch {
		return [];
	}
	return scopes
		.map(scope => ({ scope, file: join(legacyPoolDir(), scope, 'opencode', 'opencode.db') }))
		.filter(entry => existsSync(entry.file));
}

interface RegisteredServer {
	pid: number;
	url: string;
	ownerPid: number;
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Whether `pid` is still an `opencode serve` — a pid alone is recycled by the OS. */
async function isOpenCodeServer(pid: number): Promise<boolean> {
	if (!processAlive(pid)) return false;
	const command = process.platform === 'win32'
		? ['tasklist', '/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']
		: ['ps', '-p', String(pid), '-o', 'command='];
	try {
		const probe = Bun.spawn(command, { stdout: 'pipe', stderr: 'ignore' });
		const output = (await new Response(probe.stdout).text()).toLowerCase();
		await probe.exited;
		return output.includes('opencode') && (process.platform === 'win32' || output.includes('serve'));
	} catch {
		return false;
	}
}

/**
 * Stop Open Code 1 servers a previous Clopen left running. Servers of another
 * Clopen that is still alive (an older build sharing this `app.db`) are its own
 * business and stay.
 */
export async function sweepLegacyServers(): Promise<void> {
	for (const key of LEGACY_DB_KEYS) settingsQueries.delete(key);

	let registered: RegisteredServer[] = [];
	try {
		const stored = settingsQueries.get(REGISTRY_DB_KEY)?.value;
		const parsed = stored ? JSON.parse(stored) : [];
		registered = Array.isArray(parsed) ? parsed : [];
	} catch {
		registered = [];
	}
	if (registered.length === 0) return;

	const stillOwned: RegisteredServer[] = [];
	for (const entry of registered) {
		if (entry.ownerPid !== process.pid && processAlive(entry.ownerPid)) {
			stillOwned.push(entry);
			continue;
		}
		if (!(await isOpenCodeServer(entry.pid))) continue;
		try {
			process.kill(entry.pid, 'SIGTERM');
			debug.log('engine', `Open Code: stopped Open Code 1 server ${entry.url} (pid ${entry.pid}) left by a previous run`);
		} catch (error) {
			debug.warn('engine', `Open Code: could not stop Open Code 1 server pid ${entry.pid}`, error);
		}
	}
	if (stillOwned.length > 0) settingsQueries.set(REGISTRY_DB_KEY, JSON.stringify(stillOwned));
	else settingsQueries.delete(REGISTRY_DB_KEY);
}

/** Fold the WAL into the database file so it can be moved on its own. */
function checkpoint(file: string): void {
	const db = new Database(file);
	try {
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
	} finally {
		db.close();
	}
}

async function moveDatabase(from: string, to: string): Promise<void> {
	checkpoint(from);
	await mkdir(dirname(to), { recursive: true });
	await rename(from, to);
	// Empty after the checkpoint; a stale -shm beside the moved file would be read as its own.
	for (const suffix of ['-wal', '-shm']) await rm(from + suffix, { force: true });
}

function columns(db: Database, schema: string, table: string): string[] {
	return (db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as { name: string }[]).map(row => row.name);
}

/** Copy one scope's sessions into the carried-over database; ids already there win. */
function mergeScope(target: string, source: string): number {
	const db = new Database(target);
	try {
		db.exec(`ATTACH DATABASE '${source.replaceAll("'", "''")}' AS src`);
		let sessions = 0;
		db.transaction(() => {
			for (const table of SESSION_TABLES) {
				const shared = columns(db, 'main', table).filter(name => columns(db, 'src', table).includes(name));
				if (shared.length === 0) continue;
				const list = shared.map(name => `"${name}"`).join(', ');
				const result = db.prepare(`INSERT OR IGNORE INTO main.${table} (${list}) SELECT ${list} FROM src.${table}`).run();
				if (table === 'session') sessions = result.changes;
			}
		})();
		db.exec('DETACH DATABASE src');
		return sessions;
	} finally {
		db.close();
	}
}

/**
 * Carry Open Code 1's sessions into `databasePath` — once, before Open Code 2
 * opens it for the first time.
 */
export async function migrateLegacyData(databasePath: string): Promise<void> {
	if (existsSync(databasePath)) return;
	const databases = await legacyDatabases();
	if (databases.length === 0) return;

	await sweepLegacyServers();

	let base = databases.find(entry => entry.scope === DEFAULT_SCOPE_DIR);
	if (!base) {
		const sized = await Promise.all(databases.map(async entry => ({ entry, size: (await stat(entry.file)).size })));
		base = sized.sort((a, b) => b.size - a.size)[0].entry;
	}

	try {
		await moveDatabase(base.file, databasePath);
		debug.log('engine', `Open Code: carried Open Code 1 sessions over from scope ${base.scope}`);
	} catch (error) {
		debug.warn('engine', 'Open Code: could not carry Open Code 1 sessions over; starting with a new database', error);
		return;
	}

	for (const entry of databases) {
		if (entry === base) continue;
		try {
			checkpoint(entry.file);
			const merged = mergeScope(databasePath, entry.file);
			debug.log('engine', `Open Code: merged ${merged} Open Code 1 session(s) from scope ${entry.scope}`);
		} catch (error) {
			debug.warn('engine', `Open Code: could not merge Open Code 1 sessions from scope ${entry.scope}`, error);
		}
	}

	try {
		await mkdir(legacyArchiveDir(), { recursive: true });
		await rename(legacyPoolDir(), join(legacyArchiveDir(), `pool-${Date.now()}`));
	} catch (error) {
		debug.warn('engine', 'Open Code: could not set the Open Code 1 pool aside', error);
	}
}

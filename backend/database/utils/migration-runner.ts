import type { DatabaseConnection } from '$shared/types/database/connection';

import { debug } from '$shared/utils/logger';

export interface Migration {
	id: string;
	description: string;
	up: (db: DatabaseConnection) => void;
	down: (db: DatabaseConnection) => void;
	/**
	 * Run with foreign keys off, for a migration that rebuilds a table (SQLite
	 * cannot alter a constraint in place). Dropping the old table with foreign
	 * keys on would cascade-delete every row that references it. The pragma is
	 * a no-op inside a transaction, so the migration cannot switch it itself —
	 * the runner switches it before opening the transaction and back after,
	 * the order SQLite documents for a table rebuild. migration-runner.test.ts
	 * keeps this flag in agreement with each migration's SQL.
	 */
	foreignKeysOff?: boolean;
}

/**
 * Run `step` so that it either happens completely or not at all — a
 * migration with its record, or a seeder with its record.
 *
 * A migration that stopped halfway — a crash, an error, Ctrl+C, a restart —
 * used to leave its first statements applied and itself unrecorded, so the
 * next start ran it again over a half-changed schema and failed for good
 * ("table already exists"). Inside one transaction with its record, an
 * interrupted migration simply has not happened, and the next start does it.
 */
export function atomically(db: DatabaseConnection, step: () => void, options: { foreignKeysOff?: boolean } = {}): void {
	// Put back what the connection had, rather than assume it was on.
	const foreignKeysWere = options.foreignKeysOff
		? (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys
		: null;
	if (foreignKeysWere !== null) db.exec('PRAGMA foreign_keys = OFF');
	try {
		db.exec('BEGIN IMMEDIATE');
		try {
			step();
			db.exec('COMMIT');
		} catch (error) {
			// Some failures (a full disk) end the transaction themselves; the
			// ROLLBACK then fails too, and must not hide the error that matters.
			try {
				db.exec('ROLLBACK');
			} catch {
				// Already rolled back.
			}
			throw error;
		}
	} finally {
		if (foreignKeysWere !== null) db.exec(`PRAGMA foreign_keys = ${foreignKeysWere ? 'ON' : 'OFF'}`);
	}
}

/** The database holds migrations this version of Clopen does not have. */
export class NewerDataError extends Error {
	constructor(readonly migrationIds: string[]) {
		super(
			`This data was last used by a newer Clopen (database changes ${migrationIds.join(', ')}). ` +
			'Install it: bun add -g @myrialabs/clopen@latest — or, if you went back on purpose, start with CLOPEN_ALLOW_NEWER_DATA=1'
		);
		this.name = 'NewerDataError';
	}
}

export class MigrationRunner {
	private db: DatabaseConnection;
	private migrations: Migration[] = [];

	constructor(db: DatabaseConnection) {
		this.db = db;
		this.ensureMigrationsTable();
	}

	private ensureMigrationsTable(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS migrations (
				id TEXT PRIMARY KEY,
				description TEXT NOT NULL,
				executed_at TEXT NOT NULL
			)
		`);
	}

	addMigration(migration: Migration): void {
		this.migrations.push(migration);
	}

	/**
	 * `newerData`: what to do about migrations this code does not have. `refuse`
	 * (an installed Clopen) stops before touching anything; `warn` (development,
	 * where a database carries other branches' migrations, or an explicit
	 * CLOPEN_ALLOW_NEWER_DATA) logs them and carries on.
	 */
	async runMigrations(options: { newerData?: 'refuse' | 'warn' } = {}): Promise<void> {
		debug.log('database', '🔄 Running database migrations...');

		// Get already executed migrations
		const executedMigrations = this.db.prepare(`
			SELECT id FROM migrations ORDER BY id
		`).all() as { id: string }[];

		const executedIds = new Set(executedMigrations.map(m => m.id));

		// Data a newer Clopen already changed. Running older code on it is how
		// a downgrade breaks quietly — a column it never heard of, a table it
		// drops into — so refuse, and say what to install.
		const known = new Set(this.migrations.map(m => m.id));
		const fromNewer = [...executedIds].filter(id => !known.has(id)).sort();
		if (fromNewer.length > 0) {
			if (options.newerData !== 'warn') throw new NewerDataError(fromNewer);
			debug.warn('database', `⚠️ Database has migrations this code does not know (${fromNewer.join(', ')}) — continuing`);
		}

		// Sort migrations by ID to ensure order
		const sortedMigrations = this.migrations.sort((a, b) => a.id.localeCompare(b.id));

		let executedCount = 0;

		for (const migration of sortedMigrations) {
			if (!executedIds.has(migration.id)) {
				debug.log('database', `📋 Running migration: ${migration.id} - ${migration.description}`);
				
				try {
					atomically(this.db, () => {
						migration.up(this.db);
						this.db.prepare(`
							INSERT INTO migrations (id, description, executed_at)
							VALUES (?, ?, ?)
						`).run(migration.id, migration.description, new Date().toISOString());
					}, migration);

					executedCount++;
					debug.log('database', `✅ Migration ${migration.id} completed`);
				} catch (error) {
					debug.error('database', `❌ Migration ${migration.id} failed:`, error);
					throw error;
				}
			}
		}

		if (executedCount === 0) {
			debug.log('database', 'ℹ️  No new migrations to run');
		} else {
			debug.log('database', `✅ Executed ${executedCount} migrations successfully`);
		}
	}

	async rollbackMigration(migrationId: string): Promise<void> {
		debug.log('database', `🔄 Rolling back migration: ${migrationId}`);

		const migration = this.migrations.find(m => m.id === migrationId);
		if (!migration) {
			throw new Error(`Migration ${migrationId} not found`);
		}

		try {
			atomically(this.db, () => {
				migration.down(this.db);
				this.db.prepare(`
					DELETE FROM migrations WHERE id = ?
				`).run(migrationId);
			}, migration);

			debug.log('database', `✅ Migration ${migrationId} rolled back successfully`);
		} catch (error) {
			debug.error('database', `❌ Rollback of ${migrationId} failed:`, error);
			throw error;
		}
	}

	getExecutedMigrations(): string[] {
		const migrations = this.db.prepare(`
			SELECT id FROM migrations ORDER BY id
		`).all() as { id: string }[];

		return migrations.map(m => m.id);
	}

	getPendingMigrations(): string[] {
		const executed = new Set(this.getExecutedMigrations());
		return this.migrations
			.filter(m => !executed.has(m.id))
			.sort((a, b) => a.id.localeCompare(b.id))
			.map(m => m.id);
	}
}
import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Two-step sign-in and the list of addresses Clopen opens from';

/**
 * One row per account, created the first time either feature is used.
 *
 *   - `totp_secret` — the authenticator app's key, sealed like every stored
 *     secret (backend/database/crypto). Null: two-step sign-in is off.
 *   - `totp_last_step` — the 30-second step of the last accepted code, so a
 *     code works once.
 *   - `backup_codes` — JSON array of hashes; a used code is removed.
 *   - `ip_allowlist` — JSON array of `{ range, label }`, enforced only while
 *     `ip_allowlist_enabled` is 1.
 *
 * Kept out of the `settings` table on purpose: every row there can be written
 * by the generic settings routes, which would skip the checks that keep the
 * owner from locking themselves out.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Creating auth_security table...');
	db.exec(`
		CREATE TABLE IF NOT EXISTS auth_security (
			user_id TEXT PRIMARY KEY,
			totp_secret TEXT,
			totp_enabled_at TEXT,
			totp_last_step INTEGER NOT NULL DEFAULT 0,
			backup_codes TEXT NOT NULL DEFAULT '[]',
			ip_allowlist_enabled INTEGER NOT NULL DEFAULT 0,
			ip_allowlist TEXT NOT NULL DEFAULT '[]',
			FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		)
	`);
	debug.log('migration', 'auth_security table created');
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP TABLE IF EXISTS auth_security');
};


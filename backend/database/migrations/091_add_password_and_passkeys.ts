import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Sign in with a password or a passkey, and recover with a one-time link';

/**
 * Signing in used to mean pasting a 56-character token the owner was shown
 * once at setup. Two ways replace it for people:
 *
 *   - `users.password_hash` — an argon2id hash (Bun.password). Empty until the
 *     owner chooses one; an install that predates this keeps signing in with
 *     its access token until then.
 *   - `passkeys` — WebAuthn credentials (Face ID, Touch ID, Windows Hello, a
 *     security key). `public_key` is the credential's key as a JWK, `algorithm`
 *     its COSE id; nothing secret is stored.
 *
 * `device_codes.purpose` tells a pairing link ("Add a device") from a recovery
 * link (`clopen recover`), which signs the browser in and then asks for a new
 * password. Access tokens stay, for scripts and other programs.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Adding password, passkeys and recovery links...');

	const userColumns = db.prepare(`PRAGMA table_info(users)`).all() as { name: string }[];
	if (!userColumns.some((column) => column.name === 'password_hash')) {
		db.exec(`ALTER TABLE users ADD COLUMN password_hash TEXT`);
	}

	const codeColumns = db.prepare(`PRAGMA table_info(device_codes)`).all() as { name: string }[];
	if (!codeColumns.some((column) => column.name === 'purpose')) {
		db.exec(`ALTER TABLE device_codes ADD COLUMN purpose TEXT NOT NULL DEFAULT 'pair'`);
	}

	db.exec(`
		CREATE TABLE IF NOT EXISTS passkeys (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			credential_id TEXT NOT NULL UNIQUE,
			public_key TEXT NOT NULL,
			algorithm INTEGER NOT NULL,
			sign_count INTEGER NOT NULL DEFAULT 0,
			transports TEXT,
			name TEXT NOT NULL,
			rp_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			last_used_at TEXT,
			FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
		)
	`);
	db.exec(`CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id)`);

	debug.log('migration', 'Password, passkeys and recovery links added');
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP TABLE IF EXISTS passkeys');
	db.exec('ALTER TABLE device_codes DROP COLUMN purpose');
	db.exec('ALTER TABLE users DROP COLUMN password_hash');
};

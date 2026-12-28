import { getDatabase } from '../index';
import { open, seal } from '../crypto/envelope';

export interface DBAuthSecurity {
	user_id: string;
	/** Base32 authenticator key, opened; null while two-step sign-in is off — or if the key cannot be opened. */
	totp_secret: string | null;
	totp_enabled_at: string | null;
	totp_last_step: number;
	/** JSON array of backup code hashes. */
	backup_codes: string;
	ip_allowlist_enabled: number;
	/** JSON array of `{ range, label }`. */
	ip_allowlist: string;
}

/** Create the account's row if it is not there yet. */
function ensureRow(userId: string): void {
	getDatabase().prepare('INSERT OR IGNORE INTO auth_security (user_id) VALUES (?)').run(userId);
}

export const authSecurityQueries = {
	get(userId: string): DBAuthSecurity | null {
		const row = getDatabase().prepare('SELECT * FROM auth_security WHERE user_id = ?').get(userId) as DBAuthSecurity | null;
		return row ? { ...row, totp_secret: open(row.totp_secret) } : null;
	},

	enableTotp(userId: string, secret: string, lastStep: number, backupCodeHashes: string[]): void {
		ensureRow(userId);
		getDatabase().prepare(`
			UPDATE auth_security SET totp_secret = ?, totp_enabled_at = ?, totp_last_step = ?, backup_codes = ? WHERE user_id = ?
		`).run(seal(secret), new Date().toISOString(), lastStep, JSON.stringify(backupCodeHashes), userId);
	},

	disableTotp(userId: string): void {
		getDatabase().prepare(`
			UPDATE auth_security SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = 0, backup_codes = '[]' WHERE user_id = ?
		`).run(userId);
	},

	/** Record a code's time step as used. False if it, or a later one, already was. */
	useTotpStep(userId: string, step: number): boolean {
		const result = getDatabase().prepare(
			'UPDATE auth_security SET totp_last_step = ? WHERE user_id = ? AND totp_last_step < ?'
		).run(step, userId, step) as { changes: number };
		return result.changes > 0;
	},

	setBackupCodes(userId: string, hashes: string[]): void {
		getDatabase().prepare('UPDATE auth_security SET backup_codes = ? WHERE user_id = ?').run(JSON.stringify(hashes), userId);
	},

	/** The address list as stored. The install has one account, so at most one row. */
	getIpAllowlist(): Pick<DBAuthSecurity, 'ip_allowlist_enabled' | 'ip_allowlist'> | null {
		return getDatabase().prepare('SELECT ip_allowlist_enabled, ip_allowlist FROM auth_security LIMIT 1').get() as
			Pick<DBAuthSecurity, 'ip_allowlist_enabled' | 'ip_allowlist'> | null;
	},

	setIpAllowlist(userId: string, enabled: boolean, entriesJson: string): void {
		ensureRow(userId);
		getDatabase().prepare('UPDATE auth_security SET ip_allowlist_enabled = ?, ip_allowlist = ? WHERE user_id = ?')
			.run(enabled ? 1 : 0, entriesJson, userId);
	},

	/** Turn everything here off (recovery). The address list is kept, switched off. */
	clear(userId: string): void {
		this.disableTotp(userId);
		getDatabase().prepare('UPDATE auth_security SET ip_allowlist_enabled = 0 WHERE user_id = ?').run(userId);
	}
};

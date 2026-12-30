import type { DatabaseConnection } from '$shared/types/database/connection';
import { debug } from '$shared/utils/logger';

export const description = 'Notifications and pairing links end with the session that made them';

/**
 * A device that was signed out kept receiving notifications — chat titles,
 * sign-in alerts — and a pairing link it had made still signed another device
 * in. Both now carry the session they were made in. A trigger removes them
 * with it, because sessions are deleted in many places: signing out, signing
 * out everywhere, revoking, expiry, a new password, recovery.
 *
 * Subscriptions from before have no session. A device adds its own the next
 * time Clopen is opened on it.
 */
export const up = (db: DatabaseConnection): void => {
	debug.log('migration', 'Tying push subscriptions and device codes to sessions...');
	db.exec('ALTER TABLE push_subscriptions ADD COLUMN session_id TEXT');
	db.exec('ALTER TABLE device_codes ADD COLUMN session_id TEXT');
	db.exec(`
		CREATE TRIGGER end_access_with_session AFTER DELETE ON auth_sessions
		BEGIN
			DELETE FROM push_subscriptions WHERE session_id = OLD.id;
			DELETE FROM device_codes WHERE session_id = OLD.id AND claimed_at IS NULL;
		END
	`);
};

export const down = (db: DatabaseConnection): void => {
	db.exec('DROP TRIGGER IF EXISTS end_access_with_session');
	db.exec('ALTER TABLE push_subscriptions DROP COLUMN session_id');
	db.exec('ALTER TABLE device_codes DROP COLUMN session_id');
};

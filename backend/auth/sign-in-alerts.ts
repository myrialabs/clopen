/**
 * Every sign-in, in one place: written to the history (Settings → Sign-in &
 * Devices → Devices) and told to the devices already signed in — a toast on
 * open ones, a push on phones that allow notifications.
 *
 * Call it before the new connection is authenticated, so the toast goes to the
 * other devices and not to the one signing in.
 */

import { auditLogQueries } from '$backend/database/queries';
import { sendPushToUser } from '$backend/push/sender';
import { ws } from '$backend/utils/ws';
import { parseUserAgent } from '$shared/utils/user-agent';
import { networkOf } from './ip-range';
import type { SessionSource } from './auth-service';

const SIGNED_IN = ['auth:login', 'auth:claim-device-code', 'auth:setup'] as const;
const CODES_FAILED = 'auth:two-factor-failed';

const HOW: Partial<Record<SessionSource, string>> = {
	password: 'Signed in with password',
	passkey: 'Signed in with a passkey',
	pat: 'Signed in with an access token',
	'device-link': 'Signed in with a device link',
	recovery: 'Signed in with a recovery link'
};

/** Older versions logged every reconnect of a signed-in browser as a sign-in. */
const OLD_RECONNECT = 'Signed in via session token';
/** Lines older versions wrote, in today's words. */
const OLD_WORDING: Record<string, string> = {
	'Signed in via pat token': 'Signed in with an access token',
	'A new device signed in': 'Signed in with a device link'
};

export interface SignInEvent {
	userId: string;
	source: SessionSource;
	ipAddress: string | undefined;
	userAgent: string | undefined;
	/** Added to the history line, e.g. "and a backup code". */
	note?: string;
}

function alert(userId: string, title: string, event: { ipAddress?: string; userAgent?: string }, kind: 'sign-in' | 'password' = 'sign-in'): void {
	const device = parseUserAgent(event.userAgent).label;
	const body = event.ipAddress ? `${device}, from ${event.ipAddress}` : device;
	ws.emit.user(userId, 'auth:sign-in-alert', { kind, title, message: body });
	// Never rejects, and signing in does not wait for push services.
	void sendPushToUser(userId, { title, body: `${body}. Not you? Sign it out in Settings.`, tag: `${kind}-${Date.now()}` });
}

export function recordSignIn(event: SignInEvent): void {
	const how = HOW[event.source] ?? 'Signed in';
	auditLogQueries.logEvent({
		userId: event.userId,
		actorUserId: event.userId,
		eventType: event.source === 'device-link' || event.source === 'recovery' ? 'auth:claim-device-code' : 'auth:login',
		eventDetails: event.note ? `${how} ${event.note}` : how,
		ipAddress: event.ipAddress,
		userAgent: event.userAgent?.slice(0, 512)
	});
	alert(event.userId, 'New sign-in to Clopen', event);
}

/** Whether someone has signed in from this address (IPv6: this network) before. */
export function hasSignedInFrom(ipAddress: string | undefined): boolean {
	if (!ipAddress) return false;
	const network = networkOf(ipAddress);
	return auditLogQueries.getRecentByTypes(SIGNED_IN, 200).some((row) => !!row.ip_address && networkOf(row.ip_address) === network);
}

/** Someone had the right password but not the code — the password is known. */
export function recordFailedCodes(event: Omit<SignInEvent, 'source' | 'note'>): void {
	auditLogQueries.logEvent({
		userId: event.userId,
		eventType: CODES_FAILED,
		eventDetails: 'Right password, wrong codes',
		ipAddress: event.ipAddress,
		userAgent: event.userAgent?.slice(0, 512)
	});
	alert(event.userId, 'Someone has your Clopen password but not the code', event);
}

/** Told to every device; the one that made the change ignores it (auth.svelte.ts). */
export function alertPasswordChange(userId: string, event: { ipAddress?: string; userAgent?: string }): void {
	alert(userId, 'Your Clopen password was changed', event, 'password');
}

/** A passkey signs in on its own and outlives a new password, so the owner hears of each one. */
export function alertPasskeyAdded(userId: string, name: string): void {
	void sendPushToUser(userId, { title: 'A passkey was added to Clopen', body: `${name}. Not you? Remove it in Settings.`, tag: `passkey-${Date.now()}` });
}

export interface SignInHistoryEntry {
	id: string;
	at: string;
	what: string;
	failed: boolean;
	ipAddress: string | null;
	userAgent: string | null;
}

export function signInHistory(limit = 30): SignInHistoryEntry[] {
	return auditLogQueries.getRecentByTypes([...SIGNED_IN, CODES_FAILED], limit, OLD_RECONNECT).map((row) => ({
		id: row.id,
		// SQLite's datetime('now') is UTC without saying so.
		at: `${row.created_at.replace(' ', 'T')}Z`,
		what: OLD_WORDING[row.event_details ?? ''] ?? row.event_details ?? 'Signed in',
		failed: row.event_type === CODES_FAILED,
		ipAddress: row.ip_address,
		userAgent: row.user_agent
	}));
}

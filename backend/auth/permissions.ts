/**
 * Route Permission Configuration
 *
 * Defines which WebSocket routes can be reached before signing in. Clopen has
 * one account — the owner — so every other route only needs an authenticated
 * connection. Used by the auth gate in WSRouter.handleMessage().
 *
 * No Login means "this computer only": it lets the user's own browser on this
 * machine in without signing in (backend/auth/access.ts), and nothing else —
 * not a tunnel, not a reverse proxy, not another device, not a session such a
 * device got before. Every other connection is treated as if sign-in were on;
 * with no password to sign in with, it gets as far as the sign-in screen.
 */

import { getAuthMode } from '$backend/settings/system-settings';

/** Routes that can be accessed WITHOUT authentication */
export const PUBLIC_ROUTES = new Set([
	'auth:status',
	'auth:login',
	'auth:login-password',
	'auth:passkey-login-options',
	'auth:passkey-login',
	'auth:login-two-factor',
	'auth:setup',
	'auth:setup-no-auth',
	'auth:auto-login-no-auth',
	'auth:claim-device-code',
	'ws:set-context'
]);

export interface RouteCaller {
	/** Signed in on this connection. */
	authenticated: boolean;
	/** The user's own browser on this machine. */
	local: boolean;
	/** A virtual connection (a paired chat app) — vouched for by whoever opened it. */
	virtual?: boolean;
}

export function checkRouteAccess(action: string, caller: RouteCaller): { allowed: boolean; error?: string } {
	if (PUBLIC_ROUTES.has(action)) return { allowed: true };
	if (caller.virtual) return { allowed: true };

	if (getAuthMode() === 'none') {
		return caller.local
			? { allowed: true }
			: { allowed: false, error: 'Sign-in is off: Clopen only opens on the computer it runs on' };
	}

	if (!caller.authenticated) return { allowed: false, error: 'Authentication required' };
	return { allowed: true };
}

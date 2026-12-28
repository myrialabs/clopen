/**
 * Bearer-token authentication for the HTTP routes.
 *
 * The HTTP routes sit next to the WebSocket router rather than inside it, so
 * they cannot lean on `WSConnection` for identity. They all accept the same
 * `Authorization: Bearer <session-token>` the frontend already holds (issued
 * by `auth:login`, stored in `localStorage`), which this module resolves to a
 * user exactly once instead of once per route file.
 *
 * With sign-in off (No Login), only requests straight from this machine are
 * served — the same rule the WebSocket gate applies (backend/auth/permissions.ts).
 * Whether a request is one is noted by a hook in backend/index.ts, which has
 * the socket address; a request it did not see counts as not local.
 */

import { hashToken } from '../auth/tokens';
import { touchSession } from '../auth/auth-service';
import { authQueries } from '../database/queries';
import { getAuthMode } from '../settings/system-settings';

const directRequests = new WeakSet<Request>();

/** Called for every request by the server: remember the ones straight from this machine. */
export function noteDirectRequest(request: Request, direct: boolean): void {
	if (direct) directRequests.add(request);
}

export interface AuthIdentity {
	userId: string;
	sessionId: string;
}

/**
 * Resolve the caller from the request's bearer token.
 *
 * Throws an `Error` carrying a `status` property so a route can answer with
 * the right code without re-deriving it.
 */
export function authenticateRequest(request: Request): AuthIdentity {
	if (getAuthMode() === 'none' && !directRequests.has(request)) {
		throw Object.assign(new Error('Sign-in is off: Clopen only opens on the computer it runs on'), { status: 403 });
	}
	const header = request.headers.get('authorization') || request.headers.get('Authorization');
	if (!header || !header.toLowerCase().startsWith('bearer ')) {
		throw Object.assign(new Error('Authorization required'), { status: 401 });
	}
	const token = header.slice(7).trim();
	if (!token) {
		throw Object.assign(new Error('Authorization required'), { status: 401 });
	}
	const session = authQueries.getSessionByTokenHash(hashToken(token));
	if (!session) {
		throw Object.assign(new Error('Invalid session token'), { status: 401 });
	}
	if (new Date(session.expires_at) < new Date()) {
		throw Object.assign(new Error('Session expired'), { status: 401 });
	}
	const user = authQueries.getUserById(session.user_id);
	if (!user) {
		throw Object.assign(new Error('User not found'), { status: 401 });
	}
	touchSession(session);
	return { userId: user.id, sessionId: session.id };
}

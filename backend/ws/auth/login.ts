import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import type { WSConnection } from '$shared/utils/ws-server';
import {
	createOwner,
	loginWithToken,
	loginWithPassword,
	logout,
	logoutAllSessions,
	regeneratePAT,
	createOrGetNoAuthOwner,
	needsSetup,
	markOnboardingPending,
	ownerHasPassword,
	setPassword,
	issueSession
} from '$backend/auth/auth-service';
import { isSetupCodeValid, clearSetupCode } from '$backend/auth/setup-code';
import {
	deletePasskey,
	listPasskeys,
	loginOptions,
	registerPasskey,
	registrationOptions,
	verifyPasskeyLogin
} from '$backend/auth/passkeys';
import { getAuthMode, writeSystemSettings } from '$backend/settings/system-settings';
import { auditLogQueries, authQueries } from '$backend/database/queries';
import { getTokenType, hashToken } from '$backend/auth/tokens';
import { authRateLimiter } from '$backend/auth/rate-limiter';
import { clopenTunnelRunning } from '$backend/tunnel/guard';
import { ws } from '$backend/utils/ws';
import { clientIpFromConnection } from '$backend/utils/client-ip';

const authUserSchema = t.Object({
	id: t.String(),
	name: t.String(),
	color: t.String(),
	avatar: t.String(),
	createdAt: t.String()
});

const signedInSchema = t.Object({
	user: authUserSchema,
	sessionToken: t.String(),
	expiresAt: t.String()
});

const passkeySchema = t.Object({
	id: t.String(),
	name: t.String(),
	rpId: t.String(),
	createdAt: t.String(),
	lastUsedAt: t.Union([t.String(), t.Null()])
});

const LOCAL_ONLY = 'Sign-in is off: Clopen only opens on the computer it runs on';

/** With sign-in off, nothing but this machine's own browser may sign in (backend/auth/permissions.ts). */
function refuseRemoteWhenNoLogin(conn: WSConnection): void {
	if (getAuthMode() === 'none' && !ws.isLocal(conn)) throw new Error(LOCAL_ONLY);
}

/**
 * Run a credential check under the rate limiter for this client's address:
 * a lockout first, a recorded failure on error, a clean slate on success.
 */
async function limited<T>(conn: WSConnection, route: string, attempt: () => Promise<T> | T): Promise<T> {
	const ip = ws.getRemoteAddress(conn);
	const lockout = authRateLimiter.check(ip, route);
	if (lockout) throw new Error(lockout);
	try {
		const result = await attempt();
		authRateLimiter.recordSuccess(ip, route);
		return result;
	} catch (err) {
		authRateLimiter.recordFailure(ip, route);
		throw err;
	}
}

function audit(conn: WSConnection, userId: string, eventType: string, eventDetails: string): void {
	auditLogQueries.logEvent({ userId, actorUserId: userId, eventType, eventDetails, ipAddress: clientIpFromConnection(conn) });
}

/** Bind a fresh session to this connection and return what the client keeps. */
function signIn(conn: WSConnection, result: { user: { id: string; name: string; color: string; avatar: string; createdAt: string }; sessionToken: string; expiresAt: string; tokenHash: string }) {
	ws.setAuth(conn, result.user.id, result.tokenHash);
	return { user: result.user, sessionToken: result.sessionToken, expiresAt: result.expiresAt };
}

export const loginHandler = createRouter()
	// Setup — create the owner with a password (only works before setup). A
	// browser that is not on this machine must also bring the setup code the
	// server printed (backend/auth/setup-code.ts).
	.http('auth:setup', {
		data: t.Object({
			password: t.String({ minLength: 1 }),
			setupCode: t.Optional(t.String()),
			userAgent: t.Optional(t.String())
		}),
		response: signedInSchema
	}, async ({ data, conn }) => {
		// Refuse before touching any state. This route is public, so without the
		// guard a stray call against a live instance would flip the onboarding
		// marker below and send the instance back through the wizard.
		if (!needsSetup()) {
			throw new Error('Setup already completed. The owner account exists.');
		}
		if (!ws.isLocal(conn)) {
			await limited(conn, 'auth:setup', () => {
				if (!isSetupCodeValid(data.setupCode)) throw new Error('Wrong setup code. Check the server log.');
			});
		}

		const result = await createOwner(data.password, { userAgent: data.userAgent, ipAddress: clientIpFromConnection(conn) });
		clearSetupCode();

		// Mark the wizard as in-progress, so a refresh between here and
		// "Finish" resumes setup instead of looking like a completed install
		// (which is how onboarding state is inferred).
		markOnboardingPending();
		writeSystemSettings({ authMode: 'required' });
		audit(conn, result.user.id, 'auth:setup', 'Owner account created');
		return signIn(conn, result);
	})

	// Setup without sign-in — only from this machine: No Login means exactly that.
	.http('auth:setup-no-auth', {
		data: t.Object({}),
		response: signedInSchema
	}, async ({ conn }) => {
		if (!needsSetup()) {
			throw new Error('Setup already completed.');
		}
		if (!ws.isLocal(conn)) {
			throw new Error('No Login is only available on the computer Clopen runs on.');
		}

		markOnboardingPending();
		writeSystemSettings({ authMode: 'none' });
		const result = createOrGetNoAuthOwner();
		clearSetupCode();
		audit(conn, result.user.id, 'auth:setup-no-auth', 'No-auth mode enabled');
		return signIn(conn, { ...result, tokenHash: hashToken(result.sessionToken) });
	})

	// Auto-login for no-auth mode (returning visitors on this machine)
	.http('auth:auto-login-no-auth', {
		data: t.Object({}),
		response: signedInSchema
	}, async ({ conn }) => {
		if (getAuthMode() !== 'none') {
			throw new Error('Auto-login is only available in no-auth mode');
		}
		if (!ws.isLocal(conn)) throw new Error(LOCAL_ONLY);

		const result = createOrGetNoAuthOwner();
		audit(conn, result.user.id, 'auth:auto-login-no-auth', 'Auto-login in no-auth mode');
		return signIn(conn, { ...result, tokenHash: hashToken(result.sessionToken) });
	})

	// Sign in with the password.
	.http('auth:login-password', {
		data: t.Object({
			password: t.String({ minLength: 1 }),
			userAgent: t.Optional(t.String())
		}),
		response: signedInSchema
	}, async ({ data, conn }) => {
		refuseRemoteWhenNoLogin(conn);
		const result = await limited(conn, 'auth:login-password', () =>
			loginWithPassword(data.password, { userAgent: data.userAgent, ipAddress: clientIpFromConnection(conn) }));
		audit(conn, result.user.id, 'auth:login', 'Signed in with password');
		return signIn(conn, result);
	})

	// Login with token (access token or session token)
	.http('auth:login', {
		data: t.Object({
			token: t.String({ minLength: 1 }),
			userAgent: t.Optional(t.String())
		}),
		response: signedInSchema
	}, async ({ data, conn }) => {
		refuseRemoteWhenNoLogin(conn);
		const tokenType = getTokenType(data.token);
		const attempt = () => loginWithToken(data.token, { userAgent: data.userAgent, ipAddress: clientIpFromConnection(conn) });
		// Session tokens are re-authentication (reconnect) — not a guessing target.
		const result = tokenType === 'session' ? attempt() : await limited(conn, 'auth:login', attempt);
		if (tokenType !== 'session') audit(conn, result.user.id, 'auth:login', `Signed in via ${tokenType} token`);
		return signIn(conn, result);
	})

	// Passkey sign-in: options (a fresh challenge) for this address, then the assertion.
	.http('auth:passkey-login-options', {
		data: t.Object({ rpId: t.String({ minLength: 1 }) }),
		response: t.Any()
	}, async ({ data, conn }) => {
		refuseRemoteWhenNoLogin(conn);
		return loginOptions(data.rpId);
	})

	.http('auth:passkey-login', {
		data: t.Object({
			credentialId: t.String({ minLength: 1 }),
			clientDataJSON: t.String({ minLength: 1 }),
			authenticatorData: t.String({ minLength: 1 }),
			signature: t.String({ minLength: 1 }),
			userAgent: t.Optional(t.String())
		}),
		response: signedInSchema
	}, async ({ data, conn }) => {
		refuseRemoteWhenNoLogin(conn);
		const userId = await limited(conn, 'auth:passkey-login', () => verifyPasskeyLogin(data));
		const result = issueSession(userId, 'passkey', { userAgent: data.userAgent, ipAddress: clientIpFromConnection(conn) });
		audit(conn, userId, 'auth:login', 'Signed in with a passkey');
		return signIn(conn, result);
	})

	// Logout — clear session
	.http('auth:logout', {
		data: t.Object({}),
		response: t.Object({ success: t.Boolean() })
	}, async ({ conn }) => {
		const state = ws.getConnectionState(conn);
		const userId = state?.userId;
		if (state?.sessionTokenHash) logout(state.sessionTokenHash);
		ws.clearAuth(conn);
		if (userId) audit(conn, userId, 'auth:logout', 'User logged out');
		return { success: true };
	})

	// Set or change the password. Changing needs the current one, except right
	// after a recovery link (backend/auth/auth-service.ts setPassword).
	.http('auth:set-password', {
		data: t.Object({
			newPassword: t.String({ minLength: 1 }),
			currentPassword: t.Optional(t.String())
		}),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data, conn }) => {
		const userId = ws.getUserId(conn);
		await limited(conn, 'auth:set-password', () =>
			setPassword(userId, data.newPassword, { currentPassword: data.currentPassword, sessionTokenHash: ws.getSessionTokenHash(conn) }));
		audit(conn, userId, 'auth:set-password', 'Password changed');
		return { success: true };
	})

	// Turn sign-in on or off. On: needs a password, and signs every device out
	// so each signs in again. Off: only from this machine (a remote device would
	// lock itself out), and not while a tunnel exposes Clopen (backend/tunnel/guard.ts).
	.http('auth:set-mode', {
		data: t.Object({
			mode: t.Union([t.Literal('none'), t.Literal('required')])
		}),
		response: t.Object({ mode: t.Union([t.Literal('none'), t.Literal('required')]), signedOut: t.Number() })
	}, async ({ data, conn }) => {
		const userId = ws.getUserId(conn);
		if (data.mode === getAuthMode()) return { mode: data.mode, signedOut: 0 };


		if (data.mode === 'none') {
			if (!ws.isLocal(conn)) {
				throw new Error('Only possible on the computer Clopen runs on.');
			}
			if (clopenTunnelRunning()) {
				throw new Error('Stop the public tunnel to Clopen first.');
			}
			writeSystemSettings({ authMode: 'none' });
			audit(conn, userId, 'auth:set-mode', 'Sign-in turned off');
			return { mode: 'none' as const, signedOut: 0 };
		}

		if (!ownerHasPassword()) throw new Error('Choose a password first.');
		writeSystemSettings({ authMode: 'required' });
		// This device stays signed in; every other one signs in again — any of
		// them may have been let in by No Login without ever signing in.
		const keep = ws.getSessionTokenHash(conn);
		const signedOut = authQueries.deleteSessionsExcept(keep);
		ws.invalidateAllExcept(keep, 'Sign-in was turned on');
		audit(conn, userId, 'auth:set-mode', `Sign-in turned on (${signedOut} other sessions signed out)`);
		return { mode: 'required' as const, signedOut };
	})

	// Access tokens are for scripts and other programs; people use the password.
	.http('auth:regenerate-pat', {
		data: t.Object({}),
		response: t.Object({
			personalAccessToken: t.String()
		})
	}, async ({ conn }) => {
		const userId = ws.getUserId(conn);
		const pat = regeneratePAT(userId);
		audit(conn, userId, 'auth:regenerate-pat', 'Access token created');
		return { personalAccessToken: pat };
	})

	// Passkeys on this account: list, add (options then attestation), remove.
	.http('auth:list-passkeys', {
		data: t.Object({}),
		response: t.Array(passkeySchema)
	}, async ({ conn }) => listPasskeys(ws.getUserId(conn)))

	.http('auth:passkey-register-options', {
		data: t.Object({ rpId: t.String({ minLength: 1 }) }),
		response: t.Any()
	}, async ({ data, conn }) => registrationOptions(ws.getUserId(conn), data.rpId))

	.http('auth:passkey-register', {
		data: t.Object({
			clientDataJSON: t.String({ minLength: 1 }),
			attestationObject: t.String({ minLength: 1 }),
			transports: t.Optional(t.Array(t.String())),
			name: t.String()
		}),
		response: passkeySchema
	}, async ({ data, conn }) => {
		const userId = ws.getUserId(conn);
		const passkey = await registerPasskey(userId, data, data.name);
		audit(conn, userId, 'auth:passkey-added', `Passkey added: ${passkey.name}`);
		return passkey;
	})

	.http('auth:delete-passkey', {
		data: t.Object({ id: t.String({ minLength: 1 }) }),
		response: t.Object({ success: t.Boolean() })
	}, async ({ data, conn }) => {
		const userId = ws.getUserId(conn);
		const success = deletePasskey(userId, data.id);
		if (success) audit(conn, userId, 'auth:passkey-removed', 'Passkey removed');
		return { success };
	})

	// Sign out every device
	.http('auth:logout-all', {
		data: t.Object({}),
		response: t.Object({ count: t.Number() })
	}, async ({ conn }) => {
		const userId = ws.getUserId(conn);
		const count = logoutAllSessions();
		ws.emit.global('auth:force-logout', { reason: 'Signed out everywhere' });
		ws.clearAllAuth();
		audit(conn, userId, 'auth:logout-all', `Signed out every device (${count} sessions cleared)`);
		return { count };
	});

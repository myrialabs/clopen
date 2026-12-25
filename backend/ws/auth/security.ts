/**
 * Settings → Sign-in & Devices: two-step sign-in, allowed addresses and the
 * sign-in history. The rules live in backend/auth/two-factor.ts,
 * ip-allowlist.ts and sign-in-alerts.ts; signing in itself is in login.ts.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import type { WSConnection } from '$shared/utils/ws-server';
import { ownerHasPassword } from '$backend/auth/auth-service';
import { beginTwoFactor, disableTwoFactor, enableTwoFactor, renewBackupCodes, twoFactorStatus } from '$backend/auth/two-factor';
import { getIpAllowlist, saveIpAllowlist, suggestedRange } from '$backend/auth/ip-allowlist';
import { signInHistory } from '$backend/auth/sign-in-alerts';
import { authRateLimiter } from '$backend/auth/rate-limiter';
import { auditLogQueries } from '$backend/database/queries';
import { getAuthMode } from '$backend/settings/system-settings';
import { clientIpFromConnection } from '$backend/utils/client-ip';
import { ws } from '$backend/utils/ws';

function audit(conn: WSConnection, eventType: string, eventDetails: string): void {
	const userId = ws.getUserId(conn);
	auditLogQueries.logEvent({ userId, actorUserId: userId, eventType, eventDetails, ipAddress: clientIpFromConnection(conn) });
}

/** A signed-in browser left open must not be able to try codes without end. */
function withCodeLimit<T>(conn: WSConnection, attempt: () => T): T {
	const route = 'auth:two-factor-manage';
	const userId = ws.getUserId(conn);
	const lockout = authRateLimiter.check(userId, route);
	if (lockout) throw new Error(lockout);
	try {
		const result = attempt();
		authRateLimiter.recordSuccess(userId, route);
		return result;
	} catch (error) {
		authRateLimiter.recordFailure(userId, route);
		throw error;
	}
}

const allowlistSchema = t.Object({
	enabled: t.Boolean(),
	entries: t.Array(t.Object({ range: t.String(), label: t.String() }))
});

const codeSchema = t.Object({ code: t.String({ minLength: 1, maxLength: 64 }) });

export const securityHandler = createRouter()
	.http('auth:two-factor-status', {
		data: t.Object({}),
		response: t.Object({
			enabled: t.Boolean(),
			enabledAt: t.Union([t.String(), t.Null()]),
			backupCodesLeft: t.Number()
		})
	}, async ({ conn }) => twoFactorStatus(ws.getUserId(conn)))

	// A key for the authenticator app; not in force until a code confirms it.
	.http('auth:two-factor-begin', {
		data: t.Object({ account: t.String({ maxLength: 253 }) }),
		response: t.Object({ secret: t.String(), uri: t.String() })
	}, async ({ data, conn }) => {
		if (getAuthMode() !== 'required') throw new Error('Turn sign-in on first');
		if (!ownerHasPassword()) throw new Error('Choose a password first');
		return beginTwoFactor(ws.getUserId(conn), data.account);
	})

	.http('auth:two-factor-enable', {
		data: codeSchema,
		response: t.Object({ backupCodes: t.Array(t.String()) })
	}, async ({ data, conn }) => {
		const backupCodes = enableTwoFactor(ws.getUserId(conn), data.code);
		audit(conn, 'auth:two-factor-on', 'Two-step sign-in turned on');
		return { backupCodes };
	})

	.http('auth:two-factor-disable', {
		data: codeSchema,
		response: t.Object({ success: t.Boolean() })
	}, async ({ data, conn }) => {
		withCodeLimit(conn, () => disableTwoFactor(ws.getUserId(conn), data.code));
		audit(conn, 'auth:two-factor-off', 'Two-step sign-in turned off');
		return { success: true };
	})

	.http('auth:two-factor-backup-codes', {
		data: codeSchema,
		response: t.Object({ backupCodes: t.Array(t.String()) })
	}, async ({ data, conn }) => {
		const backupCodes = withCodeLimit(conn, () => renewBackupCodes(ws.getUserId(conn), data.code));
		audit(conn, 'auth:two-factor-backup-codes', 'New backup codes made');
		return { backupCodes };
	})

	.http('auth:get-ip-allowlist', {
		data: t.Object({}),
		response: t.Object({
			enabled: t.Boolean(),
			entries: t.Array(t.Object({ range: t.String(), label: t.String() })),
			/** This browser's address, what to list for it, and whether it is let in regardless. */
			yourAddress: t.Union([t.String(), t.Null()]),
			suggestedRange: t.Union([t.String(), t.Null()]),
			local: t.Boolean()
		})
	}, async ({ conn }) => {
		const ip = clientIpFromConnection(conn);
		return { ...getIpAllowlist(), yourAddress: ip ?? null, suggestedRange: ip ? suggestedRange(ip) : null, local: ws.isLocal(conn) };
	})

	.http('auth:set-ip-allowlist', {
		data: allowlistSchema,
		response: allowlistSchema
	}, async ({ data, conn }) => {
		const saved = saveIpAllowlist(ws.getUserId(conn), data, { local: ws.isLocal(conn), clientIp: clientIpFromConnection(conn) });
		audit(conn, 'auth:set-ip-allowlist', saved.enabled ? `Only ${saved.entries.length} address(es) allowed` : 'Any address allowed');
		// Devices the new list leaves out lose access now, not at their next message.
		ws.dropBlockedConnections();
		return saved;
	})

	.http('auth:sign-in-history', {
		data: t.Object({}),
		response: t.Array(t.Object({
			id: t.String(),
			at: t.String(),
			what: t.String(),
			failed: t.Boolean(),
			ipAddress: t.Union([t.String(), t.Null()]),
			userAgent: t.Union([t.String(), t.Null()])
		}))
	}, async () => signInHistory());
